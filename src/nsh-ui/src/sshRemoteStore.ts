// State, wire adapters, and actions for OpenBitFun Remote Workspaces:
// SSH hosts, ~/.ssh/config discovery, remote/local Docker containers, WSL
// distributions, Remote File Browser, Port Forwarding, and the New Workspace
// creation flow.
//
// All Tauri signatures follow `src/apps/desktop/src/api/ssh_api.rs` and
// `src/apps/desktop/src/api/commands.rs`:
// - Positional `ssh_*` and `remote_*` commands use `invokeRawCommand`.
// - Structured `{ request }` commands (`ssh_start_port_forward`, `close_workspace`,
//   `open_remote_workspace`, `open_workspace`, etc.) use `invokeCommand`.
// - Remote SSH/Docker/WSL workspaces NEVER call local `open_workspace`.

import { isCommandUnavailable } from "./hostCommands";
import { computed, signal } from "nsh";
import type { WorkspaceRecord } from "./api";
import { fleetActive, invokeCommand, invokeRawCommand, listenEvent, pickLocalDirectory } from "./bridge";
import { fleetDeviceById, refreshFleetNavigator } from "./fleetStore";
import { localizeHostError, tr } from "./i18n";
import { isDeviceOnThisMachine } from "./shared/deviceScope";
import { isRemoteWorkspace } from "./shared/workspaceUtils";
import {
  activeScene,
  activeWorkspace,
  closeWorkspace,
  deviceContext,
  insertWorkspaceRecord,
  loadWorkspaces,
  navigateScene,
  onWorkspaceChanged,
  openPathWorkspace,
  selectOpenedWorkspace,
  selectWorkspace,
  workspaces,
} from "./state";

export type WorkspaceConnectionTarget =
  | "ssh"
  | "remoteDocker"
  | "localDocker"
  | "containerSshd"
  | "wsl";

export type WorkspaceSource = "host" | WorkspaceConnectionTarget;
export type WorkspaceLocation = "current" | "other";
export type WorkspaceEnvironment = "system" | "container" | "wsl";
export type ContainerAccess = "sshd" | "docker-exec" | "auto";
export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

export interface SSHConnectionOptions {
  connectTimeoutSecs: number;
  authTimeoutSecs: number;
  authAttempts: number;
  connectAttempts: number;
}

export interface ContainerWorkspaceConfig {
  name: string;
  access: ContainerAccess;
  local: boolean;
  dockerPath: string;
  shell: string;
  user?: string;
  interactive: boolean;
}

export interface WslWorkspaceConfig {
  distribution: string;
  user?: string;
}

export interface WslDistributions {
  supported: boolean;
  distributions: string[];
}

export type SSHAuthMethod =
  | { type: "Password"; password: string }
  | { type: "PrivateKey"; keyPath: string; passphrase?: string; certificatePath?: string }
  | { type: "Agent"; keyFingerprint?: string; fallbackKeyPath?: string }
  | { type: "KeyboardInteractive"; responses: string[] }
  | { type: "None" };

export type SavedAuthType =
  | { type: "Password" }
  | { type: "PrivateKey"; keyPath: string; certificatePath?: string }
  | { type: "Agent"; keyFingerprint?: string; fallbackKeyPath?: string }
  | { type: "KeyboardInteractive" }
  | { type: "None" };

export interface SSHConnectionConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth: SSHAuthMethod;
  defaultWorkspace?: string;
  proxyJump?: string;
  proxyCommand?: string;
  container?: ContainerWorkspaceConfig;
  wsl?: WslWorkspaceConfig;
  options?: SSHConnectionOptions;
}

export interface SavedConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: SavedAuthType;
  defaultWorkspace?: string;
  lastConnected?: number;
  proxyJump?: string;
  proxyCommand?: string;
  container?: ContainerWorkspaceConfig;
  wsl?: WslWorkspaceConfig;
  options?: SSHConnectionOptions;
}

export interface ServerInfo {
  osType?: string;
  hostname?: string;
  homeDir: string;
  os?: string;
  arch?: string;
}

export interface SSHConnectionResult {
  success: boolean;
  connectionId?: string;
  error?: string;
  serverInfo?: ServerInfo;
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isFile: boolean;
  isSymlink: boolean;
  size?: number;
  modified?: number;
  permissions?: string;
}

export interface RemoteWorkspace {
  workspaceId?: string;
  connectionId: string;
  connectionName: string;
  remotePath: string;
  sshHost?: string;
}

export interface SSHConfigEntry {
  host: string;
  hostname?: string;
  port?: number;
  user?: string;
  identityFile?: string;
  certificateFile?: string;
  agent?: boolean;
  proxyJump?: string;
  proxyCommand?: string;
}

export interface SSHConfigLookupResult {
  found: boolean;
  config?: SSHConfigEntry;
}

export interface DockerContainerInfo {
  id: string;
  name: string;
  image: string;
  status: string;
  state: string;
}

export interface ConnectionTestStage {
  id: string;
  label: string;
  success: boolean;
  error?: string;
}

export interface ConnectionTestReport {
  success: boolean;
  stages?: ConnectionTestStage[];
  steps?: ConnectionTestStage[];
  latencyMs?: number;
  error?: string;
  serverInfo?: ServerInfo;
  resolvedContainerAccess?: ContainerAccess;
}

export type PortForwardDirection = "local" | "remote" | "dynamic";

export interface PortForwardRequest {
  connectionId: string;
  remotePort: number;
  remoteHost?: string;
  localPort?: number;
  exposeOnLan?: boolean;
  label?: string;
  description?: string;
}

export interface PortForward {
  id: string;
  connectionId: string;
  direction: PortForwardDirection;
  label?: string;
  description?: string;
  localHost: string;
  localPort: number;
  requestedLocalPort?: number;
  remoteHost: string;
  remotePort: number;
  activeConnections: number;
  totalConnections: number;
  lastError?: string;
}

export interface RemoteListeningPort {
  port: number;
  bindAddress: string;
  process?: string;
  pid?: number;
}

export interface ProjectFolder {
  path: string;
  remote?: {
    connectionId: string;
    connectionName: string;
    sshHost?: string;
  };
}

export type SshAuthFormKind =
  | "password"
  | "privateKey"
  | "agent"
  | "keyboardInteractive"
  | "none";

export interface SshFormState {
  name: string;
  host: string;
  port: string;
  username: string;
  authType: SshAuthFormKind;
  password: string;
  keyPath: string;
  passphrase: string;
  certificatePath: string;
  keyFingerprint: string;
  fallbackKeyPath: string;
  verificationCode: string;
  proxyJump: string;
  wslDistribution: string;
  wslUser: string;
  containerName: string;
  containerAccess: "auto" | "docker-exec";
  dockerPath: string;
  containerShell: string;
  containerUser: string;
  connectTimeoutSecs: string;
  authTimeoutSecs: string;
  authAttempts: string;
  connectAttempts: string;
}

export interface OpenSshConnectionOptions {
  deviceId?: string;
  targetType?: WorkspaceConnectionTarget;
  fixedSource?: boolean;
  edit?: boolean;
  browseAfterConnect?: boolean;
  confirmLabel?: string;
  sshConfigEntry?: SSHConfigEntry;
  containerHost?: SavedConnection;
  /** Open on the new-connection form even when saved connections exist. */
  startWithForm?: boolean;
  onConnected?: (config: SSHConnectionConfig, connectionId: string) => void;
  /** Called when the modal closes without connecting. */
  onDismiss?: () => void;
}

export type FileBrowserMode = "ssh" | "host";

export interface OpenRemoteFileBrowserOptions {
  deviceId?: string;
  homePath?: string;
  selectDirectoriesOnly?: boolean;
  connectionName?: string;
  sshHost?: string;
  onSelect?: (path: string) => void;
}

export interface OpenHostFileBrowserOptions {
  deviceId?: string;
  deviceName?: string;
  title?: string;
  confirmLabel?: string;
  initialPath?: string;
  selectDirectoriesOnly?: boolean;
  readOnly?: boolean;
  onSelect?: (path: string) => void;
}

export interface OpenNewWorkspaceOptions {
  deviceId?: string;
  step?: "choice" | "project";
  showAssistantChoice?: boolean;
}

export interface WorkspaceSourceOption {
  id: string;
  label: string;
  description: string;
  disabled?: boolean;
  target: WorkspaceConnectionTarget;
  connection?: SavedConnection;
  sshConfigEntry?: SSHConfigEntry;
  savedConnectionId?: string;
  sourceKind: "saved" | "sshConfig" | "discovered";
}

export const DEFAULT_PROJECT_SUBDIRECTORY = "OpenBitFun/Projects";
export const DEFAULT_SSH_PORT = 22;

function createEmptySshForm(): SshFormState {
  return {
    name: "",
    host: "",
    port: "22",
    username: "",
    authType: "password",
    password: "",
    keyPath: "~/.ssh/id_rsa",
    passphrase: "",
    certificatePath: "",
    keyFingerprint: "",
    fallbackKeyPath: "~/.ssh/id_rsa",
    verificationCode: "",
    proxyJump: "",
    wslDistribution: "",
    wslUser: "",
    containerName: "",
    containerAccess: "auto",
    dockerPath: "docker",
    containerShell: "/bin/sh",
    containerUser: "",
    connectTimeoutSecs: "30",
    authTimeoutSecs: "60",
    authAttempts: "3",
    connectAttempts: "1",
  };
}

// ============================================================================
// Pure POSIX & SSH Identity Helpers
// ============================================================================

export function normalizeRemotePath(path: string): string {
  const cleaned = path.replace(/\\/g, "/").trim();
  if (!cleaned) return "/";
  if (cleaned === "~" || cleaned.startsWith("~/")) {
    const collapsed = cleaned.replace(/\/+/g, "/");
    return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
  }
  const prefixed = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  const collapsed = prefixed.replace(/\/+/g, "/");
  return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

export function joinRemotePath(dir: string, fileName: string): string {
  const name = fileName.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!dir || dir === "/") return `/${name}`;
  if (dir === "~") return name ? `~/${name}` : "~";
  const base = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  return name ? `${base}/${name}` : base;
}

export function getRemoteParentPath(path: string): string | null {
  if (!path || path === "/" || path === "~") return null;
  if (path.startsWith("~/")) {
    const parts = path.slice(2).split("/").filter(Boolean);
    if (parts.length === 0) return null;
    parts.pop();
    return parts.length === 0 ? "~" : `~/${parts.join("/")}`;
  }
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return "/";
  parts.pop();
  return `/${parts.join("/")}`;
}

export function isWindowsHostPath(path: string): boolean {
  const trimmed = path.trim();
  return /^[A-Za-z]:(?:[\\/]|$)/.test(trimmed) || trimmed.startsWith("\\\\");
}

export function normalizeHostPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(trimmed)) {
    const drive = `${trimmed[0].toUpperCase()}:`;
    const rest = trimmed
      .slice(2)
      .replace(/\//g, "\\")
      .replace(/\\+/g, "\\")
      .replace(/^\\+/, "")
      .replace(/\\+$/, "");
    return rest ? `${drive}\\${rest}` : `${drive}\\`;
  }
  if (trimmed.startsWith("\\\\")) {
    const rest = trimmed
      .slice(2)
      .replace(/\//g, "\\")
      .replace(/\\+/g, "\\")
      .replace(/^\\+/, "")
      .replace(/\\+$/, "");
    return rest ? `\\\\${rest}` : "\\\\";
  }
  return normalizeRemotePath(trimmed);
}

export function joinHostPath(dir: string, fileName: string): string {
  const trimmedDir = dir.trim();
  if (isWindowsHostPath(trimmedDir)) {
    const base = normalizeHostPath(trimmedDir);
    const cleaned = fileName
      .trim()
      .replace(/\//g, "\\")
      .replace(/^\\+/, "")
      .replace(/\\+$/, "");
    if (!cleaned) return base;
    return base.endsWith("\\") ? `${base}${cleaned}` : `${base}\\${cleaned}`;
  }
  return joinRemotePath(trimmedDir, fileName);
}

export function getHostParentPath(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(trimmed)) {
    const normalized = normalizeHostPath(trimmed);
    const driveRoot = `${normalized[0]}:\\`;
    if (normalized.length <= driveRoot.length) return null;
    const parts = normalized.slice(3).split("\\").filter(Boolean);
    if (parts.length <= 1) return driveRoot;
    parts.pop();
    return `${driveRoot}${parts.join("\\")}`;
  }
  if (trimmed.startsWith("\\\\")) {
    const normalized = normalizeHostPath(trimmed);
    const parts = normalized.slice(2).split("\\").filter(Boolean);
    // Keep at least \\server\share as root.
    if (parts.length <= 2) return null;
    parts.pop();
    return `\\\\${parts.join("\\")}`;
  }
  return getRemoteParentPath(trimmed);
}

export function getBrowserParentPath(path: string): string | null {
  return browserMode() === "host" ? getHostParentPath(path) : getRemoteParentPath(path);
}

export function projectFolderName(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").pop() || path;
}

export function projectFolderKey(folder: ProjectFolder): string {
  const path = folder.path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return `${folder.remote?.connectionId ?? "host"}\n${path}`;
}

export function workspaceSourceCoordinates(source: WorkspaceSource): {
  location: WorkspaceLocation;
  environment: WorkspaceEnvironment;
} {
  return {
    location:
      source === "host" || source === "localDocker" || source === "wsl" ? "current" : "other",
    environment:
      source === "wsl"
        ? "wsl"
        : source === "host" || source === "ssh"
          ? "system"
          : "container",
  };
}

export function workspaceSourceFor(
  location: WorkspaceLocation,
  environment: WorkspaceEnvironment,
): WorkspaceSource {
  if (environment === "container") return location === "current" ? "localDocker" : "remoteDocker";
  if (environment === "wsl") {
    if (location !== "current") {
      throw new Error("Native WSL requires the current work host");
    }
    return "wsl";
  }
  return location === "current" ? "host" : "ssh";
}

export function savedConnectionTarget(connection: SavedConnection): WorkspaceConnectionTarget {
  if (connection.wsl) return "wsl";
  if (connection.container?.local) return "localDocker";
  if (connection.container?.access === "sshd") return "containerSshd";
  if (connection.container) return "remoteDocker";
  return "ssh";
}

export function dockerContainerUnavailable(container: DockerContainerInfo): boolean {
  // A stopped container appears in docker ps -a, but cannot accept docker exec.
  // Hosts that omit state can still report usability on connect.
  return Boolean(container.state && container.state !== "running");
}

export function savedConnectionConfig(connection: SavedConnection): SSHConnectionConfig {
  const { authType, lastConnected: _lastConnected, ...config } = connection;
  return {
    ...config,
    auth:
      authType.type === "Password"
        ? { type: "Password", password: "" }
        : authType.type === "KeyboardInteractive"
          ? { type: "KeyboardInteractive", responses: [] }
          : authType,
  };
}

export function formatSavedConnectionSubtitle(conn: SavedConnection): string {
  if (conn.wsl) {
    return `WSL · ${conn.wsl.distribution}${conn.wsl.user ? ` · ${conn.wsl.user}` : ""}`;
  }
  if (conn.container?.local) {
    return `Docker · ${conn.container.name}`;
  }
  const base = `${conn.username}@${conn.host}:${conn.port}`;
  const containerPart = conn.container ? ` · ${conn.container.name}` : "";
  const jumpPart = conn.proxyJump ? ` · via ${conn.proxyJump}` : "";
  return `${base}${containerPart}${jumpPart}`;
}

export function formatForwardLocalAddress(forward: PortForward): string {
  const host =
    forward.localHost === "0.0.0.0"
      ? "127.0.0.1"
      : forward.localHost === "::"
        ? "[::1]"
        : forward.localHost;
  return `${host}:${forward.localPort}`;
}

export function sshConnectionIdAliasPort(connectionId: string): number | undefined {
  if (!connectionId.startsWith("ssh-")) return undefined;
  const rest = connectionId.slice(4);
  const at = rest.indexOf("@");
  const colon = rest.lastIndexOf(":");
  const port = rest.slice(colon + 1);
  if (at < 0 || colon <= at || !/^\d+$/.test(port) || Number(port) > 65535) return undefined;
  return Number(port);
}

export function canonicalSshConnectionId(connectionId: string): string {
  if (sshConnectionIdAliasPort(connectionId) === undefined) return connectionId;
  return connectionId.slice(0, connectionId.lastIndexOf(":"));
}

export function isSshAuthenticationError(error: unknown): boolean {
  return /credentials required|authenticat|password|passphrase|private key|publickey|keyboard.interactive|challenge response|ssh agent/i.test(
    errorMessage(error),
  );
}

export function canRepairSshCredentials(authType: { type: string }, error: unknown): boolean {
  return authType.type !== "None" && isSshAuthenticationError(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const legacyMissingCommand = /command not found|no fixture|no answer|unknown command|not implemented/i;

function isRemoteWorkspaceConnectionConflictError(error: unknown): boolean {
  return errorMessage(error).includes("remote_workspace_connection_conflict:");
}

function remoteWorkspaceConnectionConflictOwner(error: unknown): string | undefined {
  return errorMessage(error).match(/bound to SSH connection (\S+);/)?.[1];
}

function resolveConnectionIdForEndpoint(
  endpoint: { host: string; port: number; username: string; suffix?: string },
  saved: readonly SavedConnection[],
  isSameTarget: (conn: SavedConnection) => boolean,
  referencedIds: readonly string[],
): string {
  const suffix = endpoint.suffix ?? "";
  const existing = saved.find(
    conn =>
      conn.host === endpoint.host &&
      conn.port === endpoint.port &&
      conn.username === endpoint.username &&
      isSameTarget(conn),
  );
  if (existing) return existing.id;

  const legacy = `ssh-${endpoint.username}@${endpoint.host}${suffix}`;

  const taken = (id: string) => saved.some(conn => canonicalSshConnectionId(conn.id) === id);
  if (!taken(legacy)) {
    const orphan = referencedIds.find(
      id => canonicalSshConnectionId(id) === legacy && sshConnectionIdAliasPort(id) === endpoint.port,
    );
    if (orphan) return orphan;
  }

  const scoped = `ssh-${endpoint.username}@${endpoint.host}#${endpoint.port}`;
  const preferred = endpoint.port === DEFAULT_SSH_PORT ? legacy : `${scoped}${suffix}`;
  if (!taken(preferred)) return preferred;
  let candidate = `${scoped}${suffix}`;
  for (let n = 2; taken(candidate); n += 1) {
    candidate = `${scoped}~${n}${suffix}`;
  }
  return candidate;
}

// ============================================================================
// Modal Visibility & Core Signals
// ============================================================================

export const newWorkspaceModalOpen = signal<boolean>(false);
export const sshConnectionModalOpen = signal<boolean>(false);
export const remoteFileBrowserOpen = signal<boolean>(false);
export const portForwardModalOpen = signal<boolean>(false);
export const authPromptOpen = signal<boolean>(false);

// A sidebar menu can open on a device other than the selected session's.
// Pin each dialog to its opener. Connection ids are unique only on that device.
const sshModalDevice = signal("");
export const newWorkspaceDeviceId = signal("");
export const sshDeviceId = computed(() =>
  sshConnectionModalOpen() ? sshModalDevice() : newWorkspaceModalOpen() ? newWorkspaceDeviceId() : deviceContext(),
);
export const authPromptDevice = signal("");
let portForwardDevice = "";
let portForwardRevision = 0;

function deviceRoute(deviceId: string) {
  return deviceId ? { target: deviceId, requireFleet: true } : undefined;
}

function connectionKey(deviceId: string, connectionId: string): string {
  return deviceId ? `${deviceId}/${connectionId}` : connectionId;
}

export function connectionStatusOf(connectionId: string, deviceId = sshDeviceId()) {
  return connectionStatuses()[connectionKey(deviceId, connectionId)];
}

// Connection inventory & liveness
const inventory = signal<{ deviceId: string; rows: SavedConnection[] } | null>(null);
function savedOn(deviceId: string): SavedConnection[] {
  const loaded = inventory();
  return loaded?.deviceId === deviceId ? loaded.rows : [];
}
export const savedConnections = computed(() => savedOn(sshDeviceId()));
export const savedConnectionsLoading = signal<boolean>(false);
export const storedPasswordMap = signal<Record<string, boolean>>({});
const configHosts = signal<{ deviceId: string; rows: SSHConfigEntry[] } | null>(null);
export const sshConfigHosts = computed(() => {
  const loaded = configHosts();
  return loaded?.deviceId === sshDeviceId() ? loaded.rows : [];
});
export const sshConfigLoading = signal<boolean>(false);
export const connectionDockerScan = createDockerScan();
export const wslDistributions = signal<WslDistributions | null>(null);
export const wslLoading = signal<boolean>(false);
export const wslError = signal<string>("");

export const connectionStatuses = signal<Record<string, ConnectionStatus>>({});
export const serverInfos = signal<Record<string, ServerInfo>>({});
export const activeConnectionId = signal<string | null>(null);
const activeConnectionConfig = signal<Pick<SSHConnectionConfig, "name" | "host"> & { deviceId: string } | null>(null);
function activeConfigOn(deviceId: string, connectionId: string) {
  const config = activeConnectionConfig();
  return config?.deviceId === deviceId && activeConnectionId() === connectionId ? config : null;
}
export const activeRemoteWorkspace = signal<RemoteWorkspace | null>(null);

// SSH Connection Dialog state
export const sshTargetType = signal<WorkspaceConnectionTarget>("ssh");
export const sshConnectionView = signal<"saved" | "new">("saved");
export const sshFixedSource = signal<boolean>(false);
export const sshEditOnly = signal<boolean>(false);
export const sshBrowseAfterConnect = signal<boolean>(true);
export const sshConfirmLabel = signal<string>("");
export const sshEditingProfile = signal<SavedConnection | null>(null);
export const sshSelectedConnectionId = signal<string | null>(null);
export const sshContainerHost = signal<SavedConnection | null>(null);
export const sshSavedSearch = signal<string>("");
export const sshConfigSearch = signal<string>("");
export const sshShowAdvanced = signal<boolean>(false);
export const sshShowPassword = signal<boolean>(false);
export const sshShowPassphrase = signal<boolean>(false);
export const sshForm = signal<SshFormState>(createEmptySshForm());
export const sshConnecting = signal<boolean>(false);
/** The connection ID currently being connected (enables crisp per-row loading feedback). */
export const sshConnectingId = signal<string | null>(null);
/** `~/.ssh/config` Host alias currently matched by the form (if any). */
export const sshMatchedConfigHost = signal<string>("");
/** Whether the user has manually typed a custom alias in the form. */
export const sshAliasCustomized = signal<boolean>(false);
export const sshTesting = signal<boolean>(false);
export const sshError = signal<string>("");
export const sshNotice = signal<string>("");
export const connectionTestReport = signal<ConnectionTestReport | null>(null);

// Auth Prompt state (credential repair / keyboard-interactive)
export const authPromptTarget = signal<SavedConnection | null>(null);
export const authPromptDescription = signal<string>("");
export const authPromptMethod = signal<
  "password" | "privateKey" | "agent" | "keyboardInteractive"
>("password");
export const authPromptUsername = signal<string>("");
export const authPromptLockUsername = signal<boolean>(true);
export const authPromptPassword = signal<string>("");
export const authPromptKeyPath = signal<string>("~/.ssh/id_rsa");
export const authPromptPassphrase = signal<string>("");
export const authPromptCertificatePath = signal<string>("");
export const authPromptVerificationCode = signal<string>("");
export const authPromptError = signal<string>("");

// Remote & Host File Browser state
export const browserMode = signal<FileBrowserMode>("ssh");
export const browserTargetDeviceId = signal<string | null>(null);
export const browserTitle = signal<string>("");
export const browserConfirmLabel = signal<string>("");
export const browserReadOnly = signal<boolean>(false);
export const browserConnectionId = signal<string | null>(null);
export const browserConnectionName = signal<string>("");
export const browserSshHost = signal<string>("");
export const browserCurrentPath = signal<string>("/tmp");
export const browserHomePath = signal<string>("/tmp");
export const browserPathInput = signal<string>("/tmp");
export const browserEditingPath = signal<boolean>(false);
export const browserEntries = signal<RemoteFileEntry[]>([]);
export const browserFilter = signal<string>("");
export const browserSelectedPath = signal<string | null>(null);
export const browserLoading = signal<boolean>(false);
export const browserBusy = signal<boolean>(false);
export const browserError = signal<string>("");
export const browserSelectDirectoriesOnly = signal<boolean>(true);
/** True while the browser picks a folder for a caller (New workspace) instead of opening one. */
export const browserPickerMode = signal<boolean>(false);
export const browserNewDirOpen = signal<boolean>(false);
export const browserNewDirName = signal<string>("");
export const browserRenamingEntry = signal<RemoteFileEntry | null>(null);
export const browserRenameValue = signal<string>("");
export const browserConfirmDeleteEntry = signal<RemoteFileEntry | null>(null);
export const browserPendingRebind = signal<{
  deviceId: string;
  connectionId: string;
  connectionName: string;
  remotePath: string;
  sshHost?: string;
  owner: string;
} | null>(null);

// Port Forwarding state
export const portForwardConnectionId = signal<string | null>(null);
export const portForwardConnectionName = signal<string>("");
export const portForwards = signal<PortForward[]>([]);
export const listeningPorts = signal<RemoteListeningPort[]>([]);
export const portForwardLoading = signal<boolean>(false);
export const detectingPorts = signal<boolean>(false);
export const portForwardSubmitting = signal<boolean>(false);
export const portForwardBusyPort = signal<number | null>(null);
export const portForwardError = signal<string>("");
export const portForwardListError = signal("");
export const listeningPortsError = signal("");
export const portForwardRemoteHost = signal<string>("127.0.0.1");
export const portForwardRemotePort = signal<string>("");
export const portForwardLocalPort = signal<string>("");
export const portForwardDescription = signal<string>("");
export const portForwardExposeOnLan = signal<boolean>(false);

// New Workspace Modal state
export const newWorkspaceStep = signal<"choice" | "project">("choice");
export const newWorkspaceShowAssistantChoice = signal<boolean>(true);
export const newWorkspaceSource = signal<WorkspaceSource>("host");
export const newWorkspaceName = signal<string>("");
export const newWorkspaceFolders = signal<ProjectFolder[]>([]);
export const newWorkspaceLocalPathInput = signal<string>("");
export const newWorkspaceSelectedHostId = signal<string | null>(null);
export const newWorkspaceSelectedEnvId = signal<string | null>(null);
export const newWorkspaceConnectedRemote = signal<ProjectFolder["remote"] | null>(null);
export const newWorkspaceBusy = signal<boolean>(false);
export const newWorkspaceError = signal<string>("");
export const workspaceDockerScan = createDockerScan();

// Derived selectors
export const activeRemoteWorkspaceForCurrent = computed<WorkspaceRecord | null>(() => {
  const ws = activeWorkspace();
  return ws?.workspaceKind === "remote" ? ws : null;
});

export const filteredSavedConnections = computed<SavedConnection[]>(() => {
  const target = sshTargetType();
  const query = sshSavedSearch().trim().toLowerCase();
  return savedConnections().filter(conn => {
    if (savedConnectionTarget(conn) !== target) return false;
    if (!query) return true;
    return (
      conn.name.toLowerCase().includes(query) ||
      conn.host.toLowerCase().includes(query) ||
      conn.username.toLowerCase().includes(query)
    );
  });
});

const LOCAL_HOST_PLACEHOLDERS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Display label for a remote workspace's host target: prefers the SSH
 * connection's alias (`saved.name` → `workspace.connectionName`) and falls back
 * to `sshHost` / `saved.host` only when no alias is recorded. Filters out
 * assistant workspaces and local placeholders (`localhost`, `127.0.0.1`, `::1`).
 */
export function remoteWorkspaceAliasOf(
  workspace:
    | {
        deviceId?: string;
        kind?: string;
        workspaceKind?: string;
        connectionId?: string;
        remoteConnectionId?: string;
        connectionName?: string;
        sshHost?: string;
      }
    | null
    | undefined,
): string | undefined {
  if (!workspace) return undefined;
  const kind = (workspace.kind ?? workspace.workspaceKind ?? "").toLowerCase();
  if (kind.includes("assistant")) return undefined;

  const connId = (workspace.connectionId ?? workspace.remoteConnectionId ?? "").trim();
  const saved = connId ? savedOn(workspace.deviceId ?? deviceContext()).find(conn => conn.id === connId) : undefined;
  const candidates = [
    saved?.name,
    workspace.connectionName,
    workspace.sshHost,
    saved?.host,
  ];
  for (const raw of candidates) {
    const value = (raw ?? "").trim();
    if (value && !LOCAL_HOST_PLACEHOLDERS.has(value.toLowerCase())) {
      return value;
    }
  }
  return undefined;
}

export const filteredSshConfigHosts = computed<SSHConfigEntry[]>(() => {
  const query = sshConfigSearch().trim().toLowerCase();
  const saved = savedConnections();
  return sshConfigHosts().filter(entry => {
    const hostname = entry.hostname || entry.host;
    const port = entry.port || DEFAULT_SSH_PORT;
    const user = entry.user || "";
    const alreadySaved = saved.some(
      c => !c.container && !c.wsl && c.host === hostname && c.port === port && c.username === user,
    );
    if (alreadySaved) return false;
    if (!query) return true;
    return (
      entry.host.toLowerCase().includes(query) ||
      hostname.toLowerCase().includes(query) ||
      user.toLowerCase().includes(query)
    );
  });
});

export const filteredBrowserEntries = computed<RemoteFileEntry[]>(() => {
  const query = browserFilter().trim().toLowerCase();
  const entries = browserEntries();
  if (!query) return entries;
  return entries.filter(entry => entry.name.toLowerCase().includes(query));
});

export const forwardedRemotePortSet = computed<Set<number>>(
  () => new Set(portForwards().map(forward => forward.remotePort)),
);

// Internal coordination state
let configLookupTimer: ReturnType<typeof setTimeout> | null = null;
let portForwardPollTimer: ReturnType<typeof setInterval> | null = null;
let forwardListRequest = 0;
let listeningPortsRequest = 0;
let directoryRequestTicket = 0;
let savedLoadTicket = 0;
let configLoadTicket = 0;
let sshModalRevision = 0;
let sshConnectedCallback: ((config: SSHConnectionConfig, connectionId: string) => void) | null = null;
// Called when a flow waiting on the SSH modal or the credential prompt is abandoned, so the
// caller (New workspace) never stays busy after the user closes the dialog it opened.
let sshDismissCallback: (() => void) | null = null;
let authPromptDismissCallback: (() => void) | null = null;

function settleConnectFlow(): void {
  sshDismissCallback = null;
  authPromptDismissCallback = null;
}
let browserSelectCallback: ((path: string) => void) | null = null;
let pendingConnectBrowseOverride: boolean | null = null;

function stopPortForwardPolling(): void {
  if (portForwardPollTimer !== null) {
    clearInterval(portForwardPollTimer);
    portForwardPollTimer = null;
  }
}

function clearConfigLookupTimer(): void {
  if (configLookupTimer !== null) {
    clearTimeout(configLookupTimer);
    configLookupTimer = null;
  }
}

export function setSshFormField<K extends keyof SshFormState>(field: K, value: SshFormState[K]): void {
  sshForm.update(prev => ({ ...prev, [field]: value }));
  connectionTestReport.set(null);
  sshError.set("");
  if (field === "name" && typeof value === "string") {
    sshAliasCustomized.set(Boolean(value.trim()));
  }
  if (field === "host") {
    connectionDockerScan.reset();
  } else if (field === "dockerPath") {
    connectionDockerScan.clearResults();
  }
  if (field === "host" && typeof value === "string") {
    const trimmed = value.trim();
    if (sshMatchedConfigHost() && sshMatchedConfigHost() !== trimmed) {
      sshMatchedConfigHost.set("");
      if (!sshAliasCustomized()) {
        sshForm.update(prev => ({ ...prev, name: "" }));
      }
    }
    scheduleSshConfigLookup(value);
  }
}

function resetSshDraft(): void {
  clearConfigLookupTimer();
  sshEditingProfile.set(null);
  sshSelectedConnectionId.set(null);
  sshContainerHost.set(null);
  sshMatchedConfigHost.set("");
  sshAliasCustomized.set(false);
  sshConfigSearch.set("");
  sshForm.set(createEmptySshForm());
  connectionDockerScan.reset();
  sshShowAdvanced.set(false);
  sshShowPassword.set(false);
  sshShowPassphrase.set(false);
  connectionTestReport.set(null);
  sshError.set("");
  sshNotice.set("");
}

export function beginNewSshConnection(): void {
  resetSshDraft();
  if (sshTargetType() === "localDocker") void loadLocalDockerContainers();
  if (sshTargetType() === "wsl") void loadWslDistributions();
  sshConnectionView.set("new");
}

export function returnToSavedSshConnections(): void {
  clearConfigLookupTimer();
  sshEditingProfile.set(null);
  sshError.set("");
  sshConnectionView.set("saved");
}

export function setSshTargetType(target: WorkspaceConnectionTarget): void {
  if (sshTargetType() === target || sshConnecting()) return;
  // Switching transport starts a separate draft. Reusing an edited SSH id
  // would replace that profile when a Docker or WSL connection is saved.
  sshModalRevision++;
  sshTesting.set(false);
  resetSshDraft();
  sshSavedSearch.set("");
  sshTargetType.set(target);
  sshConnectionView.set("saved");

  if (target === "wsl") {
    void loadWslDistributions();
  } else if (target === "localDocker") {
    void loadLocalDockerContainers();
  }
}

function scheduleSshConfigLookup(host: string): void {
  clearConfigLookupTimer();
  const trimmed = host.trim();
  const target = sshTargetType();
  if (!trimmed || target === "wsl" || target === "localDocker" || target === "remoteDocker") {
    return;
  }
  configLookupTimer = setTimeout(() => {
    if (sshConnectionModalOpen()) void lookupAndApplySshConfig(trimmed);
  }, 240);
}

async function lookupAndApplySshConfig(host: string): Promise<void> {
  const revision = sshModalRevision;
  try {
    const result = await invokeRawCommand<SSHConfigLookupResult>("ssh_get_config", { host }, deviceRoute(sshDeviceId()));
    if (revision !== sshModalRevision || !sshConnectionModalOpen() || sshForm().host.trim() !== host) return;
    if (!result?.found || !result.config) return;
    const cfg = result.config;
    sshMatchedConfigHost.set(cfg.host);
    if (cfg.proxyJump || cfg.certificateFile) {
      sshShowAdvanced.set(true);
    }
    sshForm.update(prev => ({
      ...prev,
      name: sshAliasCustomized() ? prev.name : cfg.host,
      port: cfg.port ? String(cfg.port) : prev.port,
      username: cfg.user || prev.username,
      keyPath: cfg.identityFile || prev.keyPath,
      certificatePath: cfg.certificateFile || prev.certificatePath,
      proxyJump: cfg.proxyJump || prev.proxyJump,
      authType: cfg.identityFile ? "privateKey" : cfg.agent ? "agent" : prev.authType,
    }));
  } catch {
    // Ignore missing ~/.ssh/config lookup errors while typing.
  }
}

export function fillFormFromSshConfig(entry: SSHConfigEntry): void {
  const keyPath = entry.identityFile?.trim() || "~/.ssh/id_rsa";
  const hasKey = Boolean(entry.identityFile?.trim());
  sshMatchedConfigHost.set(entry.host);
  sshAliasCustomized.set(false);
  sshForm.update(prev => ({
    ...prev,
    name: entry.host,
    host: entry.host,
    port: entry.port ? String(entry.port) : "22",
    username: entry.user || "",
    authType: hasKey ? "privateKey" : entry.agent ? "agent" : "password",
    password: "",
    keyPath,
    passphrase: "",
    certificatePath: entry.certificateFile || "",
    keyFingerprint: "",
    fallbackKeyPath: "~/.ssh/id_rsa",
    verificationCode: "",
    proxyJump: entry.proxyJump || "",
    connectTimeoutSecs: "30",
    authTimeoutSecs: "60",
    authAttempts: "3",
    connectAttempts: "1",
  }));
  if (entry.proxyJump || entry.certificateFile) {
    sshShowAdvanced.set(true);
  }
  connectionTestReport.set(null);
  sshError.set("");
}

export function populateFormFromSavedConnection(conn: SavedConnection): void {
  const target = savedConnectionTarget(conn);
  sshTargetType.set(target);
  sshEditingProfile.set(conn);
  sshSelectedConnectionId.set(conn.id);
  sshMatchedConfigHost.set("");
  sshAliasCustomized.set(Boolean(conn.name?.trim()));
  connectionDockerScan.reset();
  if (target === "remoteDocker") {
    sshContainerHost.set({ ...conn, container: undefined });
  } else {
    sshContainerHost.set(null);
  }
  const authType: SshAuthFormKind =
    conn.authType.type === "Password"
      ? "password"
      : conn.authType.type === "PrivateKey"
        ? "privateKey"
        : conn.authType.type === "Agent"
          ? "agent"
          : conn.authType.type === "KeyboardInteractive"
            ? "keyboardInteractive"
            : "none";

  sshForm.set({
    name: conn.name,
    host: conn.host,
    port: String(conn.port),
    username: conn.username,
    authType,
    password: "",
    keyPath: conn.authType.type === "PrivateKey" ? conn.authType.keyPath : "~/.ssh/id_rsa",
    passphrase: "",
    certificatePath:
      conn.authType.type === "PrivateKey" ? conn.authType.certificatePath || "" : "",
    keyFingerprint:
      conn.authType.type === "Agent" ? conn.authType.keyFingerprint || "" : "",
    fallbackKeyPath:
      conn.authType.type === "Agent"
        ? conn.authType.fallbackKeyPath || "~/.ssh/id_rsa"
        : "~/.ssh/id_rsa",
    verificationCode: "",
    proxyJump: conn.proxyJump || "",
    wslDistribution: conn.wsl?.distribution || "",
    wslUser: conn.wsl?.user || "",
    containerName: conn.container?.name || "",
    containerAccess: conn.container?.access === "docker-exec" ? "docker-exec" : "auto",
    dockerPath: conn.container?.dockerPath || "docker",
    containerShell: conn.container?.shell || "/bin/sh",
    containerUser: conn.container?.user || "",
    connectTimeoutSecs: String(conn.options?.connectTimeoutSecs ?? 30),
    authTimeoutSecs: String(conn.options?.authTimeoutSecs ?? 60),
    authAttempts: String(conn.options?.authAttempts ?? 3),
    connectAttempts: String(conn.options?.connectAttempts ?? 1),
  });
  sshShowAdvanced.set(
    Boolean(conn.proxyJump || conn.wsl?.user) ||
      (conn.authType.type === "PrivateKey" && Boolean(conn.authType.certificatePath)) ||
      (conn.authType.type === "Agent" &&
        Boolean(conn.authType.keyFingerprint || conn.authType.fallbackKeyPath)),
  );
  connectionTestReport.set(null);
  sshError.set("");
  if (target === "localDocker") void loadLocalDockerContainers();
  if (target === "wsl") void loadWslDistributions();
  if (authType === "password") {
    void checkHasStoredPassword(conn.id);
  }
}

// ============================================================================
// Data Loaders
// ============================================================================

async function readSavedConnections(deviceId: string): Promise<SavedConnection[]> {
  const rows = await invokeRawCommand<SavedConnection[]>("ssh_list_saved_connections", {}, deviceRoute(deviceId));
  return Array.isArray(rows) ? rows : [];
}

export async function loadSavedConnections(options?: { probeConnectivity?: boolean }): Promise<SavedConnection[]> {
  // The deferred startup read must not supersede a dialog opened during startup.
  if (options?.probeConnectivity === false && (sshConnectionModalOpen() || newWorkspaceModalOpen())) {
    return savedConnections();
  }
  const ticket = ++savedLoadTicket;
  const deviceId = sshDeviceId();
  const route = deviceRoute(deviceId);
  const current = () => ticket === savedLoadTicket && deviceId === sshDeviceId();
  savedConnectionsLoading.set(true);
  try {
    const normalized = await readSavedConnections(deviceId);
    if (!current()) return [];
    inventory.set({ deviceId, rows: normalized });
    if (normalized.length === 0 && !sshEditOnly()) {
      sshConnectionView.set("new");
    }
    if (normalized.length > 0 && options?.probeConnectivity !== false) {
      void Promise.all(
        normalized.map(async conn => {
          const alive = await invokeRawCommand<boolean>("ssh_is_connected", {
            connectionId: conn.id,
          }, route).catch(() => null);
          return [connectionKey(deviceId, conn.id), alive] as const;
        }),
      ).then(results => {
        if (ticket !== savedLoadTicket) return;
        const updates: Record<string, ConnectionStatus> = {};
        let changed = false;
        for (const [id, alive] of results) {
          if (alive === true && connectionStatuses()[id] !== "connected") {
            updates[id] = "connected";
            changed = true;
          } else if (alive === false && connectionStatuses()[id] === "connected") {
            updates[id] = "disconnected";
            changed = true;
          }
        }
        if (changed) {
          connectionStatuses.update(prev => ({ ...prev, ...updates }));
        }
      });
    }
    return normalized;
  } catch (error) {
    if (current()) {
      inventory.set(null);
      if (sshConnectionModalOpen() || !isCommandUnavailable(error, "ssh_list_saved_connections", legacyMissingCommand)) {
        sshError.set(errorMessage(error));
      }
    }
    return [];
  } finally {
    if (ticket === savedLoadTicket) {
      savedConnectionsLoading.set(false);
    }
  }
}

export async function checkHasStoredPassword(connectionId: string): Promise<boolean> {
  const deviceId = sshDeviceId();
  try {
    const has = await invokeRawCommand<boolean>("ssh_has_stored_password", { connectionId }, deviceRoute(deviceId));
    storedPasswordMap.update(prev => ({ ...prev, [connectionKey(deviceId, connectionId)]: Boolean(has) }));
    return Boolean(has);
  } catch {
    return false;
  }
}

export async function loadSshConfigHosts(): Promise<SSHConfigEntry[]> {
  const ticket = ++configLoadTicket;
  const deviceId = sshDeviceId();
  sshConfigLoading.set(true);
  try {
    const hosts = await invokeRawCommand<SSHConfigEntry[]>("ssh_list_config_hosts", {}, deviceRoute(deviceId));
    if (ticket !== configLoadTicket || deviceId !== sshDeviceId()) return [];
    const list = Array.isArray(hosts) ? hosts : [];
    configHosts.set({ deviceId, rows: list });
    return list;
  } catch {
    if (ticket === configLoadTicket) configHosts.set(null);
    return [];
  } finally {
    if (ticket === configLoadTicket) sshConfigLoading.set(false);
  }
}

let wslRequest = 0;

export async function loadWslDistributions(): Promise<WslDistributions | null> {
  const request = ++wslRequest;
  const device = sshDeviceId();
  const current = () => request === wslRequest && device === sshDeviceId();
  wslDistributions.set(null);
  wslLoading.set(true);
  wslError.set("");
  try {
    const result = await invokeRawCommand<WslDistributions>("ssh_list_wsl_distributions", {}, deviceRoute(device));
    if (!current()) return null;
    wslDistributions.set(result);
    if (result?.supported && result.distributions?.length > 0 && !sshForm().wslDistribution) {
      sshForm.update(prev => ({ ...prev, wslDistribution: result.distributions[0] }));
    }
    return result;
  } catch (error) {
    if (current()) {
      wslDistributions.set(null);
      wslError.set(errorMessage(error));
    }
    return null;
  } finally {
    if (request === wslRequest) wslLoading.set(false);
  }
}

function buildLocalDockerDiscoveryConfig(dockerPath = "docker"): SSHConnectionConfig {
  return {
    id: "docker-local-discovery",
    name: "Docker",
    host: "localhost",
    port: 22,
    username: "docker",
    auth: { type: "PrivateKey", keyPath: "" },
    container: {
      name: "discovery",
      local: true,
      access: "auto",
      dockerPath,
      shell: "/bin/sh",
      interactive: true,
    },
  };
}

// A scan belongs to one picker. Closing it, editing its Docker path, or selecting
// another host invalidates both the suggestions and any pending diagnostic.
function createDockerScan() {
  let revision = 0;
  const localPath = signal<string | null>(null);
  const draft = signal<{ owner: string; password: string; username: string } | null>(null);
  const authRejected = signal(false);
  const containers = signal<DockerContainerInfo[]>([]);
  const loading = signal(false);
  const error = signal("");
  const empty = signal(false);
  const hint = computed(() => error() ? localizeHostError(error()) : empty() ? tr("ssh.noDockerContainers") : "");

  function clearResults() {
    revision++;
    localPath.set(null);
    containers.set([]);
    loading.set(false);
    error.set("");
    empty.set(false);
  }

  function reset() {
    draft.set(null);
    authRejected.set(false);
    clearResults();
  }

  function credentials(host: SavedConnection) {
    // A fleet peer can have a profile with the same id. Bind input to the route as
    // well, in case the profile changes while the picker is open.
    const owner = JSON.stringify([
      sshDeviceId(), host.id, host.host, host.port, host.username, host.proxyJump, host.proxyCommand,
    ]);
    const input = draft();
    return input?.owner === owner ? input : { owner, username: host.username, password: "" };
  }

  function editCredentials(host: SavedConnection, field: "username" | "password", value: string) {
    draft.set({ ...credentials(host), [field]: value });
    clearResults();
  }

  function hostConfig(host: SavedConnection): SSHConnectionConfig {
    const config = savedConnectionConfig(host);
    const { username, password } = credentials(host);
    return { ...config, username: username.trim(), auth: password ? { type: "Password", password } : config.auth };
  }

  function offerPasswordOnAuthError(cause: unknown) {
    if (isSshAuthenticationError(cause)) authRejected.set(true);
  }

  async function scan(config: SSHConnectionConfig | Promise<SSHConnectionConfig | null>) {
    clearResults();
    const request = revision;
    const device = sshDeviceId();
    const current = () => request === revision && device === sshDeviceId();
    loading.set(true);
    try {
      const target = await config;
      if (!target || !current()) return;
      if (target.container?.local) localPath.set(target.container.dockerPath || "docker");
      const list = await invokeRawCommand<DockerContainerInfo[]>("ssh_list_docker_containers", { config: target }, deviceRoute(device));
      if (!current()) return;
      const rows = Array.isArray(list) ? list : [];
      containers.set(rows);
      empty.set(rows.length === 0);
    } catch (cause) {
      if (current()) {
        error.set(errorMessage(cause));
        offerPasswordOnAuthError(cause);
      }
    } finally {
      if (request === revision) loading.set(false);
    }
  }
  return {
    containers, localPath, hint, loading, authRejected, credentials, editCredentials, hostConfig,
    offerPasswordOnAuthError, clearResults, reset, scan,
  };
}

export function loadLocalDockerContainers() {
  return connectionDockerScan.scan(buildLocalDockerDiscoveryConfig(sshForm().dockerPath.trim() || "docker"));
}

/** Profiles remain editable if Docker or WSL is absent. A discovery on the
 * default CLI says nothing about a profile configured for a different CLI. */
export function savedEnvironmentUnavailable(conn: SavedConnection): boolean {
  if (conn.wsl) {
    const info = wslDistributions();
    return !info?.supported || !info.distributions.includes(conn.wsl.distribution);
  }
  const target = conn.container;
  if (!target?.local || connectionDockerScan.localPath() !== (target.dockerPath || "docker")) return false;
  const live = connectionDockerScan.containers().find(c => c.name === target.name || c.id === target.name);
  return !live || dockerContainerUnavailable(live);
}

export function discoverDockerContainers(config?: SSHConnectionConfig) {
  return connectionDockerScan.scan(config ?? buildSshConnectionConfig(false, false));
}

export async function refreshSshServerInfo(connectionId: string, deviceId = sshDeviceId()): Promise<ServerInfo | null> {
  try {
    const info = await invokeRawCommand<ServerInfo | null>("ssh_get_server_info", {
      connectionId,
    }, deviceRoute(deviceId));
    if (info) {
      serverInfos.update(prev => ({ ...prev, [connectionKey(deviceId, connectionId)]: info }));
    }
    return info;
  } catch {
    return null;
  }
}

export async function checkSshConnected(connectionId: string): Promise<boolean> {
  const deviceId = sshDeviceId();
  try {
    const connected = await invokeRawCommand<boolean>("ssh_is_connected", { connectionId }, deviceRoute(deviceId));
    connectionStatuses.update(prev => ({
      ...prev,
      [connectionKey(deviceId, connectionId)]: connected ? "connected" : "disconnected",
    }));
    return Boolean(connected);
  } catch {
    return false;
  }
}

export async function loadRemoteWorkspaceInfo(): Promise<RemoteWorkspace | null> {
  try {
    const info = await invokeRawCommand<RemoteWorkspace | null>("remote_get_workspace_info", {});
    activeRemoteWorkspace.set(info ?? null);
    return info ?? null;
  } catch {
    return null;
  }
}

// ============================================================================
// Form -> SSHConnectionConfig Builder
// ============================================================================

function buildAuthMethodFromForm(form: SshFormState): SSHAuthMethod {
  switch (form.authType) {
    case "password":
      return { type: "Password", password: form.password };
    case "privateKey":
      return {
        type: "PrivateKey",
        keyPath: form.keyPath.trim(),
        passphrase: form.passphrase || undefined,
        certificatePath: form.certificatePath.trim() || undefined,
      };
    case "agent":
      return {
        type: "Agent",
        keyFingerprint: form.keyFingerprint.trim() || undefined,
        fallbackKeyPath: form.fallbackKeyPath.trim() || undefined,
      };
    case "keyboardInteractive":
      return {
        type: "KeyboardInteractive",
        responses: [form.password, form.verificationCode].filter(Boolean),
      };
    case "none":
      return { type: "None" };
  }
}

function referencedConnectionIds(): string[] {
  const deviceId = sshDeviceId();
  if (deviceId && deviceId !== deviceContext()) {
    return fleetDeviceById(deviceId)?.workspaces.flatMap(ws => ws.connectionId ? [ws.connectionId] : []) ?? [];
  }
  return workspaces().flatMap(ws => ws.workspaceKind === "remote" && ws.connectionId ? [ws.connectionId] : []);
}

function remoteDockerProfileId(parent: SavedConnection, username: string, name: string): string {
  const saved = savedConnections();
  if (saved.some(profile => profile.id === parent.id)) return `${parent.id}-container-${name}`;
  // An unsaved SSH config alias is a picker option, not a persisted profile id.
  return resolveConnectionIdForEndpoint(
    { host: parent.host, port: parent.port, username, suffix: `-container-${name}` },
    saved,
    conn => !conn.container?.local && conn.container?.access !== "sshd" && conn.container?.name === name,
    referencedConnectionIds(),
  );
}

export async function buildSshConnectionConfig(
  requireContainer: boolean,
  persistsProfile = true,
): Promise<SSHConnectionConfig | null> {
  const revision = sshModalRevision;
  const target = sshTargetType();
  const form = sshForm();
  const editing = sshEditingProfile();
  const editOnly = sshEditOnly();

  if (target === "wsl") {
    const wsl = wslDistributions();
    if (!editOnly && !wsl?.supported) {
      sshError.set(wslError() || "WSL is not supported on this host.");
      return null;
    }
    const distribution = form.wslDistribution.trim();
    if (!distribution || (!editOnly && wsl && !wsl.distributions.includes(distribution))) {
      sshError.set("Select a WSL distribution.");
      return null;
    }
    const user = form.wslUser.trim();
    return {
      id: editing?.id ?? `wsl-${encodeURIComponent(distribution)}@${encodeURIComponent(user)}`,
      name: form.name.trim() || `WSL · ${distribution}${user ? ` · ${user}` : ""}`,
      host: "wsl.invalid",
      port: 0,
      username: user,
      auth: { type: "PrivateKey", keyPath: "" },
      wsl: { distribution, user: user || undefined },
      defaultWorkspace: editing?.defaultWorkspace,
      options: editing?.options,
    };
  }

  if (target === "remoteDocker") {
    const parentHost = sshContainerHost();
    if (!parentHost) {
      sshError.set("Select an SSH host for the remote Docker container.");
      return null;
    }
    if (requireContainer && !form.containerName.trim()) {
      sshError.set("Container name is required.");
      return null;
    }
    const containerName = form.containerName.trim() || "discovery";
    const hostConfig = connectionDockerScan.hostConfig(parentHost);
    return {
      ...hostConfig,
      id: !requireContainer
        ? parentHost.id
        : editing?.id || remoteDockerProfileId(parentHost, hostConfig.username, containerName),
      name: form.name.trim() || containerName,
      defaultWorkspace: editing?.defaultWorkspace,
      container: {
        name: containerName,
        local: false,
        access: form.containerAccess,
        dockerPath: form.dockerPath.trim() || "docker",
        shell: form.containerShell.trim() || "/bin/sh",
        user: form.containerUser.trim() || undefined,
        interactive: true,
      },
    };
  }

  const isLocalDocker = target === "localDocker";
  const usesContainer = target !== "ssh";
  if (!isLocalDocker && !form.host.trim()) {
    sshError.set("Host address is required.");
    return null;
  }
  if (!isLocalDocker && !form.username.trim()) {
    sshError.set("Username is required.");
    return null;
  }
  const portText = isLocalDocker ? "22" : form.port.trim();
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    sshError.set("Port must be a number between 1 and 65535.");
    return null;
  }
  if (!isLocalDocker && form.authType === "password" && !form.password && !editing) {
    sshError.set("Password is required.");
    return null;
  }
  if (!isLocalDocker && form.authType === "privateKey" && !form.keyPath.trim()) {
    sshError.set("Private key path is required.");
    return null;
  }
  if (
    !isLocalDocker &&
    !editOnly &&
    form.authType === "keyboardInteractive" &&
    !form.password &&
    !form.verificationCode
  ) {
    sshError.set("Challenge password or verification code is required.");
    return null;
  }
  if (
    usesContainer &&
    target !== "containerSshd" &&
    requireContainer &&
    !form.containerName.trim()
  ) {
    sshError.set("Container name is required.");
    return null;
  }

  const connectTimeoutSecs = Number(form.connectTimeoutSecs);
  const authTimeoutSecs = Number(form.authTimeoutSecs);
  const authAttempts = Number(form.authAttempts);
  const connectAttempts = Number(form.connectAttempts);
  if (
    !Number.isInteger(connectTimeoutSecs) ||
    connectTimeoutSecs < 1 ||
    !Number.isInteger(authTimeoutSecs) ||
    authTimeoutSecs < 1 ||
    !Number.isInteger(authAttempts) ||
    authAttempts < 1 ||
    authAttempts > 10 ||
    !Number.isInteger(connectAttempts) ||
    connectAttempts < 1 ||
    connectAttempts > 5
  ) {
    sshShowAdvanced.set(true);
    sshError.set("Invalid connection timeouts or attempt limits.");
    return null;
  }

  const hostInput = isLocalDocker ? "local-docker" : form.host.trim();
  let connectHost = hostInput;
  let matchedConfigAlias = "";
  let resolvedProxyJump = form.proxyJump.trim();
  if (!isLocalDocker) {
    try {
      const lookup = await invokeRawCommand<SSHConfigLookupResult>("ssh_get_config", {
        host: hostInput,
      }, deviceRoute(sshDeviceId()));
      if (lookup?.found && lookup.config?.host?.trim()) {
        matchedConfigAlias = lookup.config.host.trim();
      }
      if (lookup?.found && lookup.config?.hostname?.trim()) {
        connectHost = lookup.config.hostname.trim();
      }
      if (lookup?.found && lookup.config?.proxyJump && !resolvedProxyJump) {
        resolvedProxyJump = lookup.config.proxyJump;
      }
    } catch {
      // Keep manual host settings if ~/.ssh/config lookup fails.
    }
    if (revision !== sshModalRevision) return null;
  }

  const username = isLocalDocker ? form.username.trim() || "docker" : form.username.trim();
  const containerName =
    form.containerName.trim() || (target === "containerSshd" ? connectHost : "discovery");

  let id = editing?.id ?? `docker-local-${containerName}`;
  if (!editing && !isLocalDocker) {
    const isSameTarget = (conn: SavedConnection) =>
      !conn.wsl &&
      (usesContainer
        ? !conn.container?.local && conn.container?.name === containerName
        : !conn.container);
    const saved = savedConnections();
    id = resolveConnectionIdForEndpoint(
      { host: connectHost, port, username, suffix: usesContainer ? `-container-${containerName}` : "" },
      saved,
      isSameTarget,
      referencedConnectionIds(),
    );
  }

  const defaultAlias = isLocalDocker
    ? containerName
    : matchedConfigAlias || connectHost;

  return {
    id,
    name: form.name.trim() || defaultAlias,
    host: connectHost,
    port,
    username,
    auth: isLocalDocker ? { type: "PrivateKey", keyPath: "" } : buildAuthMethodFromForm(form),
    defaultWorkspace: editing?.defaultWorkspace,
    proxyJump: !isLocalDocker ? resolvedProxyJump || undefined : undefined,
    proxyCommand: editing?.proxyCommand,
    container: usesContainer
      ? {
          name: containerName,
          access: target === "containerSshd" ? "sshd" : form.containerAccess,
          local: isLocalDocker,
          dockerPath: form.dockerPath.trim() || "docker",
          shell: form.containerShell.trim() || "/bin/sh",
          user: form.containerUser.trim() || undefined,
          interactive: true,
        }
      : undefined,
    options: {
      connectTimeoutSecs,
      authTimeoutSecs,
      authAttempts,
      connectAttempts,
    },
  };
}

// ============================================================================
// Connection Actions (Test, Connect, Save, Delete, Disconnect)
// ============================================================================

export async function testSshConnection(): Promise<ConnectionTestReport | null> {
  const revision = sshModalRevision;
  const route = deviceRoute(sshDeviceId());
  sshTesting.set(true);
  connectionTestReport.set(null);
  sshError.set("");
  try {
    const config = await buildSshConnectionConfig(true, false);
    if (!config) return null;
    const report = await invokeRawCommand<ConnectionTestReport>("ssh_test_connection", { config }, route);
    if (revision !== sshModalRevision) return null;
    connectionTestReport.set(report);
    if (!report.success && sshTargetType() === "remoteDocker") {
      connectionDockerScan.offerPasswordOnAuthError(report.error);
    }
    return report;
  } catch (error) {
    if (revision !== sshModalRevision) return null;
    if (sshTargetType() === "remoteDocker") connectionDockerScan.offerPasswordOnAuthError(error);
    sshError.set(errorMessage(error));
    return null;
  } finally {
    if (revision === sshModalRevision) sshTesting.set(false);
  }
}

export async function connectWithConfig(
  config: SSHConnectionConfig,
  options: { browseAfterConnect?: boolean; deviceId?: string } = {},
): Promise<SSHConnectionResult | null> {
  const deviceId = options.deviceId ?? sshDeviceId();
  const key = connectionKey(deviceId, config.id);
  sshConnecting.set(true);
  sshConnectingId.set(config.id);
  sshError.set("");
  sshNotice.set("");
  connectionStatuses.update(prev => ({ ...prev, [key]: "connecting" }));

  try {
    const result = await invokeRawCommand<SSHConnectionResult>("ssh_connect", { config }, deviceRoute(deviceId));
    if (!result?.success) {
      const msg = result?.error || "SSH connection failed";
      throw new Error(msg);
    }

    const resolvedId = result.connectionId || config.id;
    const resolvedKey = connectionKey(deviceId, resolvedId);
    activeConnectionId.set(resolvedId);
    activeConnectionConfig.set({ deviceId, name: config.name, host: config.host });
    connectionStatuses.update(prev => ({ ...prev, [resolvedKey]: "connected" }));

    let homeDir = result.serverInfo?.homeDir?.trim() || "";
    if (result.serverInfo) {
      serverInfos.update(prev => ({ ...prev, [resolvedKey]: result.serverInfo! }));
    }
    if (!homeDir) {
      const probed = await refreshSshServerInfo(resolvedId, deviceId);
      if (probed?.homeDir?.trim()) homeDir = probed.homeDir.trim();
    }

    if (deviceId === sshDeviceId()) void loadSavedConnections();
    if (fleetActive()) void refreshFleetNavigator();
    const shouldBrowse =
      options.browseAfterConnect ??
      pendingConnectBrowseOverride ??
      sshBrowseAfterConnect();

    if (sshConnectedCallback) {
      const cb = sshConnectedCallback;
      sshConnectedCallback = null;
      settleConnectFlow();
      sshConnectionModalOpen.set(false);
      cb(config, resolvedId);
      return result;
    }

    sshConnectionModalOpen.set(false);
    if (shouldBrowse) {
      const initial = homeDir ? normalizeRemotePath(homeDir) : "/tmp";
      await openRemoteFileBrowser(resolvedId, initial, {
        deviceId,
        homePath: initial,
        selectDirectoriesOnly: true,
        connectionName: config.name,
        sshHost: config.host,
      });
    }
    return result;
  } catch (error) {
    connectionStatuses.update(prev => ({ ...prev, [key]: "error" }));
    throw error;
  } finally {
    sshConnecting.set(false);
    sshConnectingId.set(null);
  }
}

export async function submitSshConnectionForm(): Promise<void> {
  const deviceId = sshDeviceId();
  sshError.set("");
  try {
    const config = await buildSshConnectionConfig(true, true);
    if (!config) return;
    await connectWithConfig(config, { deviceId });
  } catch (error) {
    if (sshTargetType() === "remoteDocker") connectionDockerScan.offerPasswordOnAuthError(error);
    sshError.set(errorMessage(error));
  }
}

export async function saveSshConnectionForm(): Promise<boolean> {
  const route = deviceRoute(sshDeviceId());
  sshConnecting.set(true);
  sshError.set("");
  try {
    const config = await buildSshConnectionConfig(true, true);
    if (!config) return false;
    await invokeRawCommand<void>("ssh_save_connection", { config }, route);
    await loadSavedConnections();
    if (fleetActive()) void refreshFleetNavigator();
    else void loadWorkspaces();
    if (sshEditOnly()) {
      sshConnectionModalOpen.set(false);
    } else {
      sshEditingProfile.set(null);
      sshSelectedConnectionId.set(config.id);
      sshConnectionView.set("saved");
      sshNotice.set("Connection profile saved.");
    }
    return true;
  } catch (error) {
    sshError.set(errorMessage(error));
    return false;
  } finally {
    sshConnecting.set(false);
  }
}

export async function deleteSavedSshConnection(connectionId: string): Promise<boolean> {
  const revision = sshModalRevision;
  try {
    await invokeRawCommand<void>("ssh_delete_connection", { connectionId }, deviceRoute(sshDeviceId()));
    if (revision !== sshModalRevision) return true;
    if (sshSelectedConnectionId() === connectionId) {
      sshSelectedConnectionId.set(null);
    }
    await loadSavedConnections();
    return true;
  } catch (error) {
    if (revision === sshModalRevision) sshError.set(errorMessage(error));
    return false;
  }
}

export async function quickConnectSavedConnection(
  conn: SavedConnection,
  options: { browseAfterConnect?: boolean } = {},
): Promise<SSHConnectionResult | null> {
  sshError.set("");
  if (conn.authType.type === "KeyboardInteractive") {
    openAuthPrompt(conn);
    return null;
  }
  try {
    return await connectWithConfig(savedConnectionConfig(conn), options);
  } catch (error) {
    if (!conn.wsl && !conn.container?.local && canRepairSshCredentials(conn.authType, error)) {
      openAuthPrompt(conn);
      return null;
    }
    sshError.set(errorMessage(error));
    return null;
  }
}

export function openAuthPrompt(
  conn: SavedConnection,
  deviceId = sshDeviceId(),
  reconnect: ReconnectTarget | null = null,
): void {
  authPromptDevice.set(deviceId);
  pendingAuthReconnect = reconnect;
  authPromptTarget.set(conn);
  authPromptDescription.set(
    conn.name || `${conn.username}@${conn.host}:${conn.port}`,
  );
  authPromptMethod.set(
    conn.authType.type === "PrivateKey"
      ? "privateKey"
      : conn.authType.type === "Agent"
        ? "agent"
        : conn.authType.type === "KeyboardInteractive"
          ? "keyboardInteractive"
          : "password",
  );
  authPromptUsername.set(conn.username || "");
  authPromptLockUsername.set(Boolean(conn.username?.trim()));
  authPromptPassword.set("");
  authPromptKeyPath.set(
    conn.authType.type === "PrivateKey" ? conn.authType.keyPath : "~/.ssh/id_rsa",
  );
  authPromptPassphrase.set("");
  authPromptCertificatePath.set(
    conn.authType.type === "PrivateKey" ? conn.authType.certificatePath || "" : "",
  );
  authPromptVerificationCode.set("");
  authPromptError.set("");
  authPromptOpen.set(true);
}

export function closeAuthPrompt(): void {
  pendingAuthReconnect = null;
  const dismissed = authPromptDismissCallback;
  authPromptDismissCallback = null;
  authPromptOpen.set(false);
  authPromptTarget.set(null);
  authPromptPassword.set("");
  authPromptPassphrase.set("");
  authPromptVerificationCode.set("");
  authPromptError.set("");
  if (dismissed) {
    sshConnectedCallback = null;
    dismissed();
  }
}

export async function submitAuthPrompt(): Promise<void> {
  const conn = authPromptTarget();
  if (!conn || sshConnecting()) return;
  const method = authPromptMethod();
  const username = authPromptUsername().trim();
  if (!username) {
    authPromptError.set("Username is required.");
    return;
  }
  let auth: SSHAuthMethod;
  if (method === "password") {
    if (!authPromptPassword()) {
      authPromptError.set("Password is required.");
      return;
    }
    auth = { type: "Password", password: authPromptPassword() };
  } else if (method === "privateKey") {
    if (!authPromptKeyPath().trim()) {
      authPromptError.set("Private key path is required.");
      return;
    }
    auth = {
      type: "PrivateKey",
      keyPath: authPromptKeyPath().trim(),
      passphrase: authPromptPassphrase().trim() || undefined,
      certificatePath: authPromptCertificatePath().trim() || undefined,
    };
  } else if (method === "agent") {
    auth = { type: "Agent" };
  } else {
    const responses = [authPromptPassword(), authPromptVerificationCode()].filter(Boolean);
    if (responses.length === 0) {
      authPromptError.set("Verification code or password is required.");
      return;
    }
    auth = { type: "KeyboardInteractive", responses };
  }

  authPromptError.set("");
  try {
    const config: SSHConnectionConfig = {
      id: conn.id,
      name: conn.name,
      host: conn.host,
      port: conn.port,
      username,
      auth,
      defaultWorkspace: conn.defaultWorkspace,
      proxyJump: conn.proxyJump,
      proxyCommand: conn.proxyCommand,
      container: conn.container,
      wsl: conn.wsl,
      options: conn.options,
    };
    const reconnect = pendingAuthReconnect;
    const result = await connectWithConfig(config, {
      deviceId: authPromptDevice(),
      browseAfterConnect: reconnect ? false : undefined,
    });
    closeAuthPrompt();
    if (reconnect && result) {
      await activateReconnectedWorkspace(reconnect, result.connectionId || conn.id);
    }
  } catch (error) {
    authPromptError.set(errorMessage(error));
  }
}

export async function disconnectSsh(connectionId: string, deviceId = sshDeviceId()): Promise<void> {
  await invokeRawCommand<void>("ssh_disconnect", { connectionId }, deviceRoute(deviceId));
  connectionStatuses.update(prev => ({ ...prev, [connectionKey(deviceId, connectionId)]: "disconnected" }));
  if (activeConfigOn(deviceId, connectionId)) {
    activeConnectionId.set(null);
    activeConnectionConfig.set(null);
  }
  if (remoteFileBrowserOpen() && browserTargetDeviceId() === deviceId && browserConnectionId() === connectionId) {
    closeRemoteFileBrowser();
  }
  if (portForwardModalOpen() && portForwardDevice === deviceId && portForwardConnectionId() === connectionId) {
    closePortForwardModal();
  }
}

// ============================================================================
// Remote File Browser & Remote Workspace Open/Close
// ============================================================================

function browserHostRoute() {
  return deviceRoute(browserTargetDeviceId() ?? "");
}

function normalizeHostDirectoryEntries(raw: unknown): RemoteFileEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: RemoteFileEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const node = item as Record<string, unknown>;
    const path = typeof node.path === "string" ? node.path : "";
    const name = typeof node.name === "string" && node.name ? node.name : projectFolderName(path);
    if (!path || !name) continue;
    const isDir = Boolean(node.isDirectory ?? node.is_directory ?? node.isDir ?? node.is_dir);
    const isSymlink = Boolean(node.isSymlink ?? node.is_symlink);
    const size = typeof node.size === "number" ? node.size : undefined;
    entries.push({ name, path, isDir, isFile: !isDir, isSymlink, size });
  }
  return entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export async function loadRemoteDirectory(path: string): Promise<boolean> {
  const mode = browserMode();
  const connectionId = browserConnectionId();
  if (mode === "ssh" && !connectionId) return false;
  const ticket = ++directoryRequestTicket;
  const normalized = mode === "host" ? normalizeHostPath(path) : normalizeRemotePath(path);

  browserLoading.set(true);
  browserError.set("");
  browserSelectedPath.set(null);
  browserEditingPath.set(false);

  try {
    let sorted: RemoteFileEntry[];
    if (mode === "host") {
      const nodes = await invokeCommand<unknown[]>(
        "get_directory_children",
        { path: normalized, remoteConnectionId: "" },
        browserHostRoute(),
      );
      if (ticket !== directoryRequestTicket) return false;
      sorted = normalizeHostDirectoryEntries(nodes);
    } else {
      const entries = await invokeRawCommand<RemoteFileEntry[]>("remote_read_dir", {
        connectionId: connectionId!,
        path: normalized,
      }, browserHostRoute());
      if (ticket !== directoryRequestTicket) return false;
      sorted = [...(Array.isArray(entries) ? entries : [])].sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }
    browserEntries.set(sorted);
    browserCurrentPath.set(normalized);
    browserPathInput.set(normalized);
    return true;
  } catch (error) {
    if (ticket === directoryRequestTicket) {
      browserError.set(errorMessage(error));
    }
    return false;
  } finally {
    if (ticket === directoryRequestTicket) {
      browserLoading.set(false);
    }
  }
}

export async function checkRemoteExists(connectionId: string, path: string, deviceId = deviceContext()): Promise<boolean> {
  return Boolean(
    await invokeRawCommand<boolean>("remote_exists", {
      connectionId,
      path: normalizeRemotePath(path),
    }, deviceRoute(deviceId)),
  );
}

export async function createRemoteDirectory(
  rawNameOrPath: string,
  navigateInto = true,
): Promise<boolean> {
  const mode = browserMode();
  const trimmed = rawNameOrPath.trim();
  if (!trimmed) return false;
  if (mode === "host") {
    if (browserReadOnly()) return false;
    const isAbs = trimmed.startsWith("/") || isWindowsHostPath(trimmed);
    const targetPath = isAbs
      ? normalizeHostPath(trimmed)
      : joinHostPath(browserCurrentPath(), trimmed);
    browserBusy.set(true);
    browserError.set("");
    try {
      await invokeCommand<unknown>(
        "create_directory",
        { path: targetPath, remoteConnectionId: "" },
        browserHostRoute(),
      );
      browserNewDirOpen.set(false);
      browserNewDirName.set("");
      await loadRemoteDirectory(navigateInto ? targetPath : browserCurrentPath());
      return true;
    } catch (error) {
      browserError.set(errorMessage(error));
      return false;
    } finally {
      browserBusy.set(false);
    }
  }

  const connectionId = browserConnectionId();
  if (!connectionId) return false;
  const deviceId = browserTargetDeviceId() ?? deviceContext();
  const targetPath = trimmed.startsWith("/")
    ? normalizeRemotePath(trimmed)
    : joinRemotePath(browserCurrentPath(), trimmed);

  browserBusy.set(true);
  browserError.set("");
  try {
    const alreadyExists = await checkRemoteExists(connectionId, targetPath, deviceId).catch(() => false);
    if (!alreadyExists) {
      await invokeRawCommand<void>("remote_create_dir", {
        connectionId,
        path: targetPath,
        recursive: true,
      }, deviceRoute(deviceId));
    }
    browserNewDirOpen.set(false);
    browserNewDirName.set("");
    if (navigateInto) {
      await loadRemoteDirectory(targetPath);
    } else {
      await loadRemoteDirectory(browserCurrentPath());
    }
    return true;
  } catch (error) {
    browserError.set(errorMessage(error));
    return false;
  } finally {
    browserBusy.set(false);
  }
}

export async function submitRemoteRename(): Promise<boolean> {
  const mode = browserMode();
  const entry = browserRenamingEntry();
  const nextName = browserRenameValue().trim();
  if (!entry || !nextName) return false;
  if (mode === "host" && browserReadOnly()) return false;
  if (nextName === entry.name) {
    browserRenamingEntry.set(null);
    return true;
  }
  const connectionId = browserConnectionId();
  if (mode === "ssh" && !connectionId) return false;

  const parent =
    mode === "host"
      ? (getHostParentPath(entry.path) ?? browserCurrentPath())
      : (getRemoteParentPath(entry.path) ?? "/");
  const newPath =
    mode === "host" ? joinHostPath(parent, nextName) : joinRemotePath(parent, nextName);
  browserBusy.set(true);
  browserError.set("");
  try {
    if (mode === "host") {
      await invokeCommand<unknown>(
        "rename_file",
        { oldPath: entry.path, newPath, remoteConnectionId: "" },
        browserHostRoute(),
      );
    } else {
      await invokeRawCommand<void>("remote_rename", {
        connectionId: connectionId!,
        oldPath: entry.path,
        newPath,
      }, browserHostRoute());
    }
    browserRenamingEntry.set(null);
    browserRenameValue.set("");
    await loadRemoteDirectory(browserCurrentPath());
    return true;
  } catch (error) {
    browserError.set(errorMessage(error));
    return false;
  } finally {
    browserBusy.set(false);
  }
}

export async function confirmRemoteDelete(): Promise<boolean> {
  const mode = browserMode();
  const entry = browserConfirmDeleteEntry();
  if (!entry) return false;
  if (mode === "host" && browserReadOnly()) return false;
  const connectionId = browserConnectionId();
  if (mode === "ssh" && !connectionId) return false;

  browserBusy.set(true);
  browserError.set("");
  try {
    if (mode === "host") {
      if (entry.isDir) {
        await invokeCommand<unknown>(
          "delete_directory",
          { path: entry.path, recursive: true, remoteConnectionId: "" },
          browserHostRoute(),
        );
      } else {
        await invokeCommand<unknown>(
          "delete_file",
          { path: entry.path, remoteConnectionId: "" },
          browserHostRoute(),
        );
      }
    } else {
      await invokeRawCommand<void>("remote_remove", {
        connectionId: connectionId!,
        path: entry.path,
        recursive: entry.isDir,
      }, browserHostRoute());
    }
    browserConfirmDeleteEntry.set(null);
    await loadRemoteDirectory(browserCurrentPath());
    return true;
  } catch (error) {
    browserError.set(errorMessage(error));
    return false;
  } finally {
    browserBusy.set(false);
  }
}

/**
 * Opens and activates a remote workspace on an SSH/Docker/WSL connection.
 * Never calls local `open_workspace`.
 */
export async function openRemoteWorkspace(
  connectionId: string,
  remotePath: string,
  options: {
    deviceId?: string;
    connectionName?: string;
    sshHost?: string;
    rebindConnection?: boolean;
  } = {},
): Promise<boolean> {
  const normalizedPath = normalizeRemotePath(remotePath);
  const deviceId = options.deviceId ?? deviceContext();
  const route = deviceRoute(deviceId);
  const saved = savedOn(deviceId).find(conn => conn.id === connectionId);
  const active = activeConfigOn(deviceId, connectionId);
  const connectionName =
    options.connectionName?.trim() ||
    saved?.name ||
    active?.name ||
    "Remote";
  const sshHost =
    options.sshHost?.trim() ||
    saved?.host ||
    active?.host ||
    undefined;

  browserBusy.set(true);
  browserError.set("");
  try {
    let openedRecord: WorkspaceRecord | null = null;
    try {
      openedRecord = await invokeCommand<WorkspaceRecord>("open_remote_workspace", {
        remotePath: normalizedPath,
        connectionId,
        connectionName,
        ...(sshHost ? { sshHost } : {}),
        ...(options.rebindConnection ? { rebindConnection: true } : {}),
      }, route);
    } catch (error) {
      if (isRemoteWorkspaceConnectionConflictError(error)) {
        const ownerId = remoteWorkspaceConnectionConflictOwner(error) || "";
        const ownerName =
          savedOn(deviceId).find(c => c.id === ownerId)?.name || ownerId || "another connection";
        browserPendingRebind.set({
          deviceId,
          connectionId,
          connectionName,
          remotePath: normalizedPath,
          sshHost,
          owner: ownerName,
        });
        return false;
      }
      if (!isCommandUnavailable(error, "open_remote_workspace", legacyMissingCommand)) {
        throw error;
      }
    }

    try {
      await invokeRawCommand<void>("remote_open_workspace", {
        connectionId,
        remotePath: normalizedPath,
      }, route);
    } catch (remoteErr) {
      // Older CLI hosts could register the workspace without exposing the
      // separate activation command. Only tolerate that gap after registration.
      if (!openedRecord || !isCommandUnavailable(remoteErr, "remote_open_workspace", legacyMissingCommand)) {
        throw remoteErr;
      }
    }

    await loadWorkspaces();
    if (deviceId && !fleetDeviceById(deviceId)) throw new Error(tr("error.peerOffline"));
    if (fleetActive()) {
      // Only opening a folder changes the selected workspace. Never insert a
      // peer record into the previous device's list, even for matching ids.
      if (deviceId && deviceId !== deviceContext()) {
        const id = openedRecord?.id ?? fleetDeviceById(deviceId)?.workspaces.find(ws =>
          ws.connectionId === connectionId && normalizeRemotePath(ws.rootPath) === normalizedPath,
        )?.workspaceId;
        if (!id) throw new Error(tr("workspace.directoryUnavailable"));
        selectWorkspace(id, { deviceId });
        if (deviceContext() !== deviceId) throw new Error(tr("workspace.directoryUnavailable"));
      }
      void refreshFleetNavigator();
    }

    if (openedRecord?.id && !workspaces().some(ws => ws.id === openedRecord?.id)) {
      workspaces.update(current => insertWorkspaceRecord(current, openedRecord!));
    }
    const matched =
      (openedRecord?.id ? workspaces().find(ws => ws.id === openedRecord?.id) : undefined) ??
      workspaces().find(
        ws =>
          ws.workspaceKind === "remote" &&
          ws.connectionId === connectionId &&
          normalizeRemotePath(ws.rootPath) === normalizedPath,
      );

    if (matched) {
      selectWorkspace(matched.id);
    }

    activeRemoteWorkspace.set({
      workspaceId: matched?.id ?? openedRecord?.id,
      connectionId,
      connectionName,
      remotePath: normalizedPath,
      sshHost,
    });
    connectionStatuses.update(prev => ({ ...prev, [connectionKey(deviceId, connectionId)]: "connected" }));
    browserPendingRebind.set(null);
    remoteFileBrowserOpen.set(false);
    sshConnectionModalOpen.set(false);
    newWorkspaceModalOpen.set(false);
    return true;
  } catch (error) {
    // New Workspace can open a picked or newly created folder after the
    // browser has closed. Surface the failure in the dialog still on screen.
    const destination = newWorkspaceModalOpen() && !remoteFileBrowserOpen() ? newWorkspaceError : browserError;
    destination.set(errorMessage(error));
    return false;
  } finally {
    browserBusy.set(false);
  }
}

export async function confirmRemoteWorkspaceRebind(): Promise<boolean> {
  const pending = browserPendingRebind();
  if (!pending || browserBusy()) return false;
  const fromWorkspace = newWorkspaceModalOpen() && !remoteFileBrowserOpen();
  if (fromWorkspace) newWorkspaceBusy.set(true);
  try {
    const opened = await openRemoteWorkspace(pending.connectionId, pending.remotePath, {
      deviceId: pending.deviceId,
      connectionName: pending.connectionName,
      sshHost: pending.sshHost,
      rebindConnection: true,
    });
    if (opened && fromWorkspace) navigateScene("sessions");
    return opened;
  } finally {
    if (fromWorkspace) newWorkspaceBusy.set(false);
  }
}

export function cancelRemoteWorkspaceRebind(): void {
  browserPendingRebind.set(null);
}

export async function confirmBrowserSelection(): Promise<void> {
  if (browserLoading()) return;
  const mode = browserMode();
  if (mode === "host") {
    if (browserReadOnly()) {
      closeRemoteFileBrowser();
      return;
    }
    const chosen = browserSelectDirectoriesOnly()
      ? browserCurrentPath()
      : browserSelectedPath() || browserCurrentPath();
    if (!chosen) return;
    if (browserSelectCallback) {
      const cb = browserSelectCallback;
      browserSelectCallback = null;
      remoteFileBrowserOpen.set(false);
      cb(chosen);
      return;
    }
    const target = browserTargetDeviceId();
    browserBusy.set(true);
    browserError.set("");
    try {
      await openPathWorkspace(chosen, target ?? deviceContext());
      remoteFileBrowserOpen.set(false);
      newWorkspaceModalOpen.set(false);
      navigateScene("sessions");
    } catch (error) {
      browserError.set(errorMessage(error));
    } finally {
      browserBusy.set(false);
    }
    return;
  }

  const connectionId = browserConnectionId();
  if (!connectionId) return;
  const chosen = browserSelectDirectoriesOnly()
    ? browserCurrentPath()
    : browserSelectedPath() || browserCurrentPath();

  if (browserSelectCallback) {
    const cb = browserSelectCallback;
    browserSelectCallback = null;
    remoteFileBrowserOpen.set(false);
    cb(chosen);
    return;
  }

  await openRemoteWorkspace(connectionId, chosen, {
    deviceId: browserTargetDeviceId() ?? deviceContext(),
    connectionName: browserConnectionName(),
    sshHost: browserSshHost(),
  });
}

export async function closeWorkspaceRecord(workspaceId: string, deviceId = deviceContext()): Promise<void> {
  const target = workspaces().find(ws => ws.id === workspaceId);
  await closeWorkspace(workspaceId, deviceId);
  // Fleet hosts already reconcile their active context in close_workspace.
  // remote_close_workspace clears it unconditionally, including a newly
  // activated workspace, so keep this extra call on the legacy path only.
  if (deviceId) return;
  if (target?.workspaceKind === "remote") {
    const currentRemote = activeRemoteWorkspace();
    if (!currentRemote || currentRemote.workspaceId === workspaceId) {
      await invokeRawCommand<void>("remote_close_workspace", {}).catch(() => undefined);
      activeRemoteWorkspace.set(null);
    }
  }
  await loadWorkspaces();
}

export async function closeCurrentRemoteWorkspace(): Promise<void> {
  const currentRemote = activeRemoteWorkspace();
  const active = activeWorkspace();
  await invokeRawCommand<void>("remote_close_workspace", {});
  activeRemoteWorkspace.set(null);
  const wsId =
    currentRemote?.workspaceId ??
    (active?.workspaceKind === "remote" ? active.id : undefined);
  if (wsId) {
    await invokeCommand<void>("close_workspace", { workspaceId: wsId }).catch(() => undefined);
  }
  if (fleetActive()) {
    await refreshFleetNavigator();
  } else {
    await loadWorkspaces();
  }
}

export async function removeRemoteWorkspaceEntry(
  connectionId: string,
  remotePath: string,
): Promise<void> {
  await invokeRawCommand<void>("remote_remove_workspace", {
    connectionId,
    remotePath: normalizeRemotePath(remotePath),
  });
}

// ============================================================================
// Port Forwarding Actions
// ============================================================================

export async function loadPortForwards(connectionId: string): Promise<PortForward[]> {
  if (!portForwardModalOpen() || connectionId !== portForwardConnectionId()) return [];
  const request = ++forwardListRequest;
  portForwardLoading.set(true);
  try {
    const list = await invokeRawCommand<PortForward[]>("ssh_list_port_forwards", {
      connectionId,
    }, deviceRoute(portForwardDevice));
    const normalized = Array.isArray(list) ? list : [];
    if (request !== forwardListRequest) return [];
    portForwards.set(normalized);
    portForwardListError.set("");
    return normalized;
  } catch (error) {
    if (request === forwardListRequest) portForwardListError.set(errorMessage(error));
    return [];
  } finally {
    if (request === forwardListRequest) portForwardLoading.set(false);
  }
}

export async function detectRemoteListeningPorts(
  connectionId = portForwardConnectionId() ?? "",
): Promise<RemoteListeningPort[]> {
  if (!connectionId) return [];
  const request = ++listeningPortsRequest;
  detectingPorts.set(true);
  try {
    const ports = await invokeRawCommand<RemoteListeningPort[]>(
      "ssh_list_remote_listening_ports",
      { connectionId },
      deviceRoute(portForwardDevice),
    );
    const normalized = Array.isArray(ports) ? ports : [];
    if (request !== listeningPortsRequest) return [];
    listeningPorts.set(normalized);
    listeningPortsError.set("");
    return normalized;
  } catch (error) {
    if (request === listeningPortsRequest) listeningPortsError.set(errorMessage(error));
    return [];
  } finally {
    if (request === listeningPortsRequest) detectingPorts.set(false);
  }
}

export async function startPortForward(request: PortForwardRequest): Promise<PortForward | null> {
  const revision = portForwardRevision;
  portForwardError.set("");
  const labelText = (request.label ?? request.description ?? "").trim() || undefined;
  const payload: Record<string, unknown> = {
    connectionId: request.connectionId,
    remoteHost: request.remoteHost?.trim() || "127.0.0.1",
    remotePort: request.remotePort,
    ...(request.localPort && request.localPort > 0 ? { localPort: request.localPort } : {}),
    exposeOnLan: request.exposeOnLan === true,
    ...(labelText ? { label: labelText, description: labelText } : {}),
  };
  try {
    const forward = await invokeCommand<PortForward>("ssh_start_port_forward", payload, deviceRoute(portForwardDevice));
    if (revision !== portForwardRevision) return null;
    await loadPortForwards(request.connectionId);
    return revision === portForwardRevision ? forward : null;
  } catch (error) {
    if (revision === portForwardRevision) portForwardError.set(errorMessage(error));
    return null;
  }
}

export async function submitPortForwardForm(): Promise<boolean> {
  const connectionId = portForwardConnectionId();
  if (!connectionId || portForwardSubmitting()) return false;
  const remotePortText = portForwardRemotePort().trim();
  const localPortText = portForwardLocalPort().trim();
  const remotePort = Number(remotePortText);
  if (
    !/^\d+$/.test(remotePortText) ||
    !Number.isInteger(remotePort) ||
    remotePort < 1 ||
    remotePort > 65535
  ) {
    portForwardError.set("Remote port must be between 1 and 65535.");
    return false;
  }
  let localPort: number | undefined;
  if (localPortText) {
    const parsedLocal = Number(localPortText);
    if (!/^\d+$/.test(localPortText) || !Number.isInteger(parsedLocal) || parsedLocal < 1 || parsedLocal > 65535) {
      portForwardError.set("Local port must be between 1 and 65535.");
      return false;
    }
    localPort = parsedLocal;
  }

  const revision = portForwardRevision;
  portForwardSubmitting.set(true);
  try {
    const created = await startPortForward({
      connectionId,
      remoteHost: portForwardRemoteHost().trim() || "127.0.0.1",
      remotePort,
      localPort,
      exposeOnLan: portForwardExposeOnLan(),
      description: portForwardDescription().trim() || undefined,
      label: portForwardDescription().trim() || undefined,
    });
    if (created && revision === portForwardRevision) {
      portForwardRemotePort.set("");
      portForwardLocalPort.set("");
      portForwardDescription.set("");
      return true;
    }
    return false;
  } finally {
    if (revision === portForwardRevision) portForwardSubmitting.set(false);
  }
}

export async function forwardDetectedPort(port: RemoteListeningPort): Promise<void> {
  const connectionId = portForwardConnectionId();
  if (!connectionId || portForwardBusyPort() !== null) return;
  const revision = portForwardRevision;
  portForwardBusyPort.set(port.port);
  try {
    await startPortForward({
      connectionId,
      remoteHost: "127.0.0.1",
      remotePort: port.port,
      exposeOnLan: false,
      label: port.process ?? undefined,
      description: port.process ?? undefined,
    });
  } finally {
    if (revision === portForwardRevision) portForwardBusyPort.set(null);
  }
}

export async function stopPortForward(forwardId: string): Promise<void> {
  const revision = portForwardRevision;
  const connectionId = portForwardConnectionId();
  portForwardError.set("");
  try {
    await invokeRawCommand<void>("ssh_stop_port_forward", { forwardId }, deviceRoute(portForwardDevice));
    if (revision === portForwardRevision && connectionId) await loadPortForwards(connectionId);
  } catch (error) {
    if (revision === portForwardRevision) portForwardError.set(errorMessage(error));
  }
}

// ============================================================================
// New Workspace Modal Actions
// ============================================================================

export function setNewWorkspaceSource(source: WorkspaceSource): void {
  const prevLoc = workspaceSourceCoordinates(newWorkspaceSource()).location;
  const nextLoc = workspaceSourceCoordinates(source).location;
  if (prevLoc !== nextLoc) {
    newWorkspaceSelectedHostId.set(null);
  }
  newWorkspaceSource.set(source);
  newWorkspaceSelectedEnvId.set(null);
  if (nextLoc === "other" && !newWorkspaceSelectedHostId()) {
    // One known host is the only sensible choice: preselect it.
    const hosts = newWorkspaceHostOptions();
    if (hosts.length === 1) newWorkspaceSelectedHostId.set(hosts[0].id);
  }
  newWorkspaceConnectedRemote.set(null);
  newWorkspaceError.set("");
  workspaceDockerScan.reset();

  if (source === "localDocker") {
    void loadNewWorkspaceEnvironmentContainers("localDocker");
  } else if (source === "remoteDocker" && newWorkspaceSelectedHostId()) {
    void loadNewWorkspaceEnvironmentContainers("remoteDocker");
  } else if (source === "wsl") {
    void loadWslDistributions();
  }
}

export function selectNewWorkspaceHostOption(optionId: string | null): void {
  newWorkspaceSelectedHostId.set(optionId);
  newWorkspaceSelectedEnvId.set(null);
  newWorkspaceConnectedRemote.set(null);
  newWorkspaceError.set("");
  workspaceDockerScan.reset();

  if (optionId && newWorkspaceSource() === "remoteDocker") {
    void loadNewWorkspaceEnvironmentContainers("remoteDocker");
  }
}

export function loadNewWorkspaceEnvironmentContainers(target: "localDocker" | "remoteDocker") {
  // An explicit rescan can replace or remove the selected environment.
  if (newWorkspaceSelectedEnvId()) {
    newWorkspaceSelectedEnvId.set(null);
    newWorkspaceConnectedRemote.set(null);
    newWorkspaceFolders.set([]);
  }
  if (target === "localDocker") return workspaceDockerScan.scan(buildLocalDockerDiscoveryConfig());
  const host = newWorkspaceDockerHost();
  if (!host) return;
  const container: ContainerWorkspaceConfig = {
    name: "discovery", local: false, access: "auto", dockerPath: "docker", shell: "/bin/sh", interactive: true,
  };
  return workspaceDockerScan.scan({ ...workspaceDockerScan.hostConfig(host), container });
}

export const newWorkspaceHostOptions = computed<WorkspaceSourceOption[]>(() => {
  const saved = savedConnections().filter(conn => !conn.container && !conn.wsl);
  const options: WorkspaceSourceOption[] = saved.map(conn => ({
    id: conn.id,
    label: conn.name,
    description: `${conn.username}@${conn.host}:${conn.port}`,
    target: "ssh",
    connection: conn,
    savedConnectionId: conn.id,
    sourceKind: "saved",
  }));
  for (const entry of sshConfigHosts()) {
    const hostname = entry.hostname || entry.host;
    const port = entry.port || DEFAULT_SSH_PORT;
    const user = entry.user || "";
    if (
      saved.some(
        c => (c.host === hostname || c.host === entry.host) && c.port === port && c.username === user,
      )
    ) {
      continue;
    }
    options.push({
      id: `ssh-config:${entry.host}`,
      label: entry.host,
      description: user ? `${user}@${hostname}:${port}` : `${hostname}:${port}`,
      target: "ssh",
      sshConfigEntry: entry,
      sourceKind: "sshConfig",
    });
  }
  return options;
});

export const newWorkspaceDockerHost = computed<SavedConnection | undefined>((): SavedConnection | undefined => {
  const option = newWorkspaceHostOptions().find(opt => opt.id === newWorkspaceSelectedHostId());
  if (option?.connection) return option.connection;
  const entry = option?.sshConfigEntry;
  if (!option || !entry) return undefined;
  return {
    id: option.id,
    name: entry.host,
    host: entry.hostname || entry.host,
    port: entry.port || DEFAULT_SSH_PORT,
    username: entry.user || "",
    authType: entry.identityFile
      ? { type: "PrivateKey", keyPath: entry.identityFile, certificatePath: entry.certificateFile }
      : entry.agent ? { type: "Agent" } : { type: "Password" },
    proxyJump: entry.proxyJump,
    proxyCommand: entry.proxyCommand,
  };
});

export const newWorkspaceEnvOptions = computed<WorkspaceSourceOption[]>(() => {
  const source = newWorkspaceSource();
  if (source === "host" || source === "ssh") return [];
  // A saved profile supplies an alias and options, never proof that this
  // device (or the selected SSH host) actually has that environment.
  const profiles = savedConnections().filter(conn => savedConnectionTarget(conn) === source);
  if (source === "wsl") {
    const dists = wslDistributions();
    if (!dists?.supported) return [];
    const saved = profiles.filter(conn => conn.wsl && dists.distributions.includes(conn.wsl.distribution));
    const out: WorkspaceSourceOption[] = saved.map(conn => ({
      id: conn.id,
      label: conn.name,
      description: conn.wsl?.distribution || "",
      target: "wsl",
      connection: conn,
      savedConnectionId: conn.id,
      sourceKind: "saved",
    }));
    for (const dist of dists.distributions) {
      if (saved.some(c => c.wsl?.distribution === dist && !c.wsl?.user)) continue;
      const id = `wsl-${encodeURIComponent(dist)}@`;
      out.push({
        id,
        label: dist,
        description: "WSL distribution",
        target: "wsl",
        connection: {
          id,
          name: `WSL · ${dist}`,
          host: "wsl.invalid",
          port: 0,
          username: "",
          authType: { type: "PrivateKey", keyPath: "" },
          wsl: { distribution: dist },
        },
        sourceKind: "discovered",
      });
    }
    return out;
  }

  const hostConn = source === "remoteDocker" ? newWorkspaceDockerHost() : undefined;
  if (source === "remoteDocker" && !hostConn) return [];
  const username = hostConn ? workspaceDockerScan.credentials(hostConn).username.trim() : "docker";
  const containers = workspaceDockerScan.containers();
  const byName = new Map(containers.map(container => [container.name, container]));
  const savedNames = new Set<string>();
  const out: WorkspaceSourceOption[] = [];
  for (const conn of profiles) {
    const container = conn.container && byName.get(conn.container.name);
    if (!container) continue;
    if (hostConn && (conn.host !== hostConn.host || conn.port !== hostConn.port || conn.username !== username ||
        conn.proxyJump !== hostConn.proxyJump || conn.proxyCommand !== hostConn.proxyCommand)) continue;
    savedNames.add(container.name);
    out.push({
      id: conn.id,
      label: conn.name,
      description: [container.name, container.state].filter(Boolean).join(" · "),
      disabled: dockerContainerUnavailable(container),
      target: source,
      connection: conn,
      savedConnectionId: conn.id,
      sourceKind: "saved",
    });
  }
  for (const container of containers) {
    if (savedNames.has(container.name)) continue;
    const id = hostConn
      ? remoteDockerProfileId(hostConn, username, container.name)
      : `docker-local-${container.name}`;
    out.push({
      id,
      label: container.name,
      description: `${container.image} · ${container.state}`,
      disabled: dockerContainerUnavailable(container),
      target: source,
      connection: {
        ...(hostConn || {
          host: "localhost",
          port: 22,
          authType: { type: "PrivateKey", keyPath: "" },
        }),
        username,
        id,
        name: container.name,
        container: {
          name: container.name,
          local: !hostConn,
          access: "auto",
          dockerPath: "docker",
          shell: "/bin/sh",
          interactive: true,
        },
      },
      sourceKind: "discovered",
    });
  }
  return out;
});

async function connectSourceOptionForNewWorkspace(
  source: WorkspaceConnectionTarget,
): Promise<NonNullable<ProjectFolder["remote"]> | null> {
  const deviceId = newWorkspaceDeviceId();
  const existingRemote = newWorkspaceConnectedRemote();
  if (existingRemote) return existingRemote;

  const option =
    source === "ssh"
      ? newWorkspaceHostOptions().find(o => o.id === newWorkspaceSelectedHostId())
      : newWorkspaceEnvOptions().find(o => o.id === newWorkspaceSelectedEnvId());

  if (option?.disabled) return null;
  if (option?.connection && (option.connection.username !== "" || option.connection.wsl || option.connection.container?.local)) {
    try {
      const config = savedConnectionConfig(option.connection);
      const parent = source === "remoteDocker" ? newWorkspaceDockerHost() : undefined;
      // Saved options already match the selected endpoint and user. A direct
      // container sshd or a separately routed profile owns its own credential.
      if (parent && config.container?.access !== "sshd" &&
          config.proxyJump === parent.proxyJump && config.proxyCommand === parent.proxyCommand) {
        const { password } = workspaceDockerScan.credentials(parent);
        if (password) config.auth = { type: "Password", password };
      }
      const res = await invokeRawCommand<SSHConnectionResult>("ssh_connect", {
        config,
      }, deviceRoute(deviceId));
      if (res?.success) {
        const cid = res.connectionId || option.connection.id;
        const key = connectionKey(deviceId, cid);
        activeConnectionId.set(cid);
        activeConnectionConfig.set({ deviceId, name: config.name, host: config.host });
        connectionStatuses.update(prev => ({ ...prev, [key]: "connected" }));
        if (res.serverInfo) {
          serverInfos.update(prev => ({ ...prev, [key]: res.serverInfo! }));
        }
        const remote = {
          connectionId: cid,
          connectionName: option.connection.name,
          sshHost: option.connection.host,
        };
        newWorkspaceConnectedRemote.set(remote);
        return remote;
      }
      throw new Error(res?.error || "SSH connection failed");
    } catch (error) {
      if (
        option.connection.wsl ||
        option.connection.container?.local ||
        !canRepairSshCredentials(option.connection.authType, error)
      ) {
        throw error;
      }
      // The saved profile is right but its secret is missing or stale: ask for it in place
      // instead of routing through the connection list.
      const conn = option.connection;
      return new Promise<NonNullable<ProjectFolder["remote"]> | null>(resolve => {
        sshConnectedCallback = (config, connectionId) => {
          const remote = { connectionId, connectionName: config.name, sshHost: config.host };
          newWorkspaceConnectedRemote.set(remote);
          void loadSavedConnections();
          resolve(remote);
        };
        pendingConnectBrowseOverride = false;
        openAuthPrompt(conn, deviceId);
        authPromptDismissCallback = () => resolve(null);
      });
    }
  }

  return new Promise<NonNullable<ProjectFolder["remote"]> | null>(resolve => {
    void openSshConnectionModal(option?.connection?.id, {
      deviceId,
      targetType: source,
      fixedSource: true,
      browseAfterConnect: false,
      startWithForm: true,
      sshConfigEntry: option?.sshConfigEntry,
      containerHost: source === "remoteDocker" ? newWorkspaceDockerHost() : undefined,
      onDismiss: () => resolve(null),
      onConnected: (config, connectionId) => {
        const remote = {
          connectionId,
          connectionName: config.name,
          sshHost: config.host,
        };
        newWorkspaceConnectedRemote.set(remote);
        void loadSavedConnections();
        resolve(remote);
      },
    });
  });
}

export function addLocalFolderToNewWorkspace(rawPath?: string): void {
  const path = (rawPath ?? newWorkspaceLocalPathInput()).trim();
  if (!path) return;
  const folder: ProjectFolder = { path };
  newWorkspaceFolders.update(current =>
    current.some(item => projectFolderKey(item) === projectFolderKey(folder))
      ? current
      : [...current, folder],
  );
  if (rawPath === undefined) {
    newWorkspaceLocalPathInput.set("");
  }
  newWorkspaceError.set("");
}

/**
 * Picks a directory on `deviceId` (default: active `deviceContext()`): uses the
 * native OS folder dialog when the target is this desktop machine, and opens
 * the in-app host directory browser for fleet peers, browsers, and phones.
 */
export async function pickDirectoryForDevice(options: {
  title: string;
  deviceId?: string;
  initialPath?: string;
  onSelect: (path: string) => void;
}): Promise<void> {
  if (isDeviceOnThisMachine(options.deviceId)) {
    const picked = await pickLocalDirectory({
      title: options.title,
      ...(options.initialPath ? { defaultPath: options.initialPath } : {}),
    });
    if (picked?.trim()) options.onSelect(picked.trim());
    return;
  }
  await openHostFileBrowser({
    deviceId: options.deviceId,
    title: options.title,
    initialPath: options.initialPath,
    selectDirectoriesOnly: true,
    onSelect: options.onSelect,
  });
}

/** Picks a folder on the target device (native picker locally; host browser on peers/web/phone). */
export async function pickLocalFolderForNewWorkspace(title: string): Promise<void> {
  try {
    if (newWorkspaceDeviceId() && !fleetActive()) throw new Error(tr("error.peerOffline"));
    await pickDirectoryForDevice({
      deviceId: newWorkspaceDeviceId(),
      title,
      initialPath: newWorkspaceLocalPathInput().trim() || undefined,
      onSelect: picked => {
        newWorkspaceLocalPathInput.set(picked);
        newWorkspaceError.set("");
      },
    });
  } catch (error) {
    newWorkspaceError.set(errorMessage(error));
  }
}

export function removeNewWorkspaceFolder(folder: ProjectFolder): void {
  const targetKey = projectFolderKey(folder);
  newWorkspaceFolders.update(current =>
    current.filter(item => projectFolderKey(item) !== targetKey),
  );
  newWorkspaceError.set("");
}

export async function browseFolderForNewWorkspace(): Promise<void> {
  const deviceId = newWorkspaceDeviceId();
  const source = newWorkspaceSource();
  newWorkspaceError.set("");
  if (source === "host") {
    addLocalFolderToNewWorkspace();
    return;
  }

  newWorkspaceBusy.set(true);
  try {
    const existingRemote = newWorkspaceFolders()[0]?.remote;
    const remote = existingRemote ?? (await connectSourceOptionForNewWorkspace(source));
    if (!remote) return;

    const probedInfo =
      serverInfos()[connectionKey(deviceId, remote.connectionId)] ?? (await refreshSshServerInfo(remote.connectionId, deviceId));
    const initialPath =
      newWorkspaceFolders().at(-1)?.path ||
      (probedInfo?.homeDir?.trim() ? normalizeRemotePath(probedInfo.homeDir) : "/tmp");

    await openRemoteFileBrowser(remote.connectionId, initialPath, {
      deviceId,
      homePath: initialPath,
      selectDirectoriesOnly: true,
      connectionName: remote.connectionName,
      sshHost: remote.sshHost,
      onSelect: selectedPath => {
        // A workspace opens one root: a new pick replaces the previous one.
        newWorkspaceFolders.set([{ path: selectedPath, remote }]);
        newWorkspaceError.set("");
      },
    });
  } catch (error) {
    newWorkspaceError.set(errorMessage(error));
  } finally {
    newWorkspaceBusy.set(false);
  }
}

export async function createAssistantFromNewWorkspace(): Promise<boolean> {
  if (newWorkspaceBusy()) return false;
  const deviceId = newWorkspaceDeviceId();
  newWorkspaceBusy.set(true);
  newWorkspaceError.set("");
  try {
    const created = await invokeCommand<WorkspaceRecord>("create_assistant_workspace", {}, deviceRoute(deviceId));
    await selectOpenedWorkspace(created, deviceId);
    if (fleetActive()) {
      void refreshFleetNavigator();
    }
    navigateScene("assistants");
    newWorkspaceModalOpen.set(false);
    return true;
  } catch (error) {
    newWorkspaceError.set(errorMessage(error));
    return false;
  } finally {
    newWorkspaceBusy.set(false);
  }
}

export async function confirmNewWorkspace(): Promise<boolean> {
  if (newWorkspaceBusy()) return false;
  const deviceId = newWorkspaceDeviceId();
  const route = deviceRoute(deviceId);
  const source = newWorkspaceSource();
  const folders = newWorkspaceFolders();
  const name = newWorkspaceName().trim();

  const typedLocalPath = source === "host" ? newWorkspaceLocalPathInput().trim() : "";
  if (folders.length === 0 && !typedLocalPath && !name) {
    newWorkspaceError.set("Workspace name is required.");
    return false;
  }
  if (folders.length === 0 && !typedLocalPath && (/[\\/]/.test(name) || name === "." || name === "..")) {
    newWorkspaceError.set("Workspace name must be a single folder name.");
    return false;
  }

  newWorkspaceBusy.set(true);
  newWorkspaceError.set("");
  try {
    const primary = folders[0];
    if (primary?.remote) {
      const opened = await openRemoteWorkspace(primary.remote.connectionId, primary.path, {
        deviceId,
        connectionName: primary.remote.connectionName,
        sshHost: primary.remote.sshHost,
      });
      if (!opened) return false;
      newWorkspaceModalOpen.set(false);
      navigateScene("sessions");
      return true;
    }

    if (primary) {
      await openPathWorkspace(primary.path, deviceId);
      newWorkspaceModalOpen.set(false);
      navigateScene("sessions");
      return true;
    }

    if (source !== "host") {
      const remote = await connectSourceOptionForNewWorkspace(source);
      if (!remote) return false;
      const info =
        serverInfos()[connectionKey(deviceId, remote.connectionId)] ?? (await refreshSshServerInfo(remote.connectionId, deviceId));
      const home = info?.homeDir?.trim();
      if (!home || !home.startsWith("/")) {
        throw new Error("The remote host did not provide an absolute home directory.");
      }
      const projectPath = joinRemotePath(
        joinRemotePath(normalizeRemotePath(home), DEFAULT_PROJECT_SUBDIRECTORY),
        name,
      );
      await invokeRawCommand<void>("remote_create_dir", {
        connectionId: remote.connectionId,
        path: projectPath,
        recursive: true,
      }, route);
      const opened = await openRemoteWorkspace(remote.connectionId, projectPath, {
        deviceId,
        connectionName: remote.connectionName,
        sshHost: remote.sshHost,
      });
      if (!opened) return false;
      newWorkspaceModalOpen.set(false);
      navigateScene("sessions");
      return true;
    }

    // Local host empty workspace creation
    const pendingInput = newWorkspaceLocalPathInput().trim();
    if (pendingInput) {
      await openPathWorkspace(pendingInput, deviceId);
      newWorkspaceModalOpen.set(false);
      navigateScene("sessions");
      return true;
    }

    const sysInfo = await invokeCommand<{ home_dir?: string; homeDir?: string }>(
      "get_system_info",
      {},
      route,
    );
    const home = (sysInfo?.homeDir ?? sysInfo?.home_dir ?? "").replace(/\\/g, "/").trim();
    if (!home) {
      throw new Error("Enter a workspace folder path or provide a host home directory.");
    }
    const projectPath = `${home.replace(/\/+$/, "")}/${DEFAULT_PROJECT_SUBDIRECTORY}/${name}`;
    await invokeCommand<unknown>("create_directory", { path: projectPath, remoteConnectionId: "" }, route);
    await openPathWorkspace(projectPath, deviceId);
    newWorkspaceModalOpen.set(false);
    return true;
  } catch (error) {
    newWorkspaceError.set(errorMessage(error));
    return false;
  } finally {
    newWorkspaceBusy.set(false);
  }
}

// ============================================================================
// Public Modal Trigger API (used by App.tsx & Scenes)
// ============================================================================

export async function openNewWorkspaceModal(options: OpenNewWorkspaceOptions = {}): Promise<void> {
  // The project form is the entry; the assistant is a secondary action on its footer.
  newWorkspaceDeviceId.set(options.deviceId ?? deviceContext());
  newWorkspaceStep.set(options.step ?? "project");
  newWorkspaceShowAssistantChoice.set(options.showAssistantChoice ?? true);
  newWorkspaceSource.set("host");
  newWorkspaceName.set("");
  newWorkspaceFolders.set([]);
  newWorkspaceLocalPathInput.set("");
  newWorkspaceSelectedHostId.set(null);
  newWorkspaceSelectedEnvId.set(null);
  newWorkspaceConnectedRemote.set(null);
  newWorkspaceError.set("");
  workspaceDockerScan.reset();
  newWorkspaceModalOpen.set(true);

  void loadSavedConnections();
  void loadSshConfigHosts();
  void loadWslDistributions();
}

export function closeNewWorkspaceModal(): void {
  if (newWorkspaceBusy()) return;
  cancelRemoteWorkspaceRebind();
  newWorkspaceModalOpen.set(false);
  workspaceDockerScan.reset();
  newWorkspaceError.set("");
}

export async function openSshConnectionModal(
  presetConnectionId?: string,
  options: OpenSshConnectionOptions = {},
): Promise<void> {
  const revision = ++sshModalRevision;
  sshModalDevice.set(options.deviceId ?? sshDeviceId());
  sshTesting.set(false);
  const abandoned = sshDismissCallback;
  sshDismissCallback = null;
  abandoned?.();
  sshConnectedCallback = options.onConnected ?? null;
  sshDismissCallback = options.onDismiss ?? null;
  pendingConnectBrowseOverride =
    options.browseAfterConnect !== undefined ? options.browseAfterConnect : null;

  sshFixedSource.set(Boolean(options.fixedSource));
  sshEditOnly.set(Boolean(options.edit));
  sshBrowseAfterConnect.set(options.browseAfterConnect ?? true);
  sshConfirmLabel.set(options.confirmLabel ?? "");
  resetSshDraft();
  sshSelectedConnectionId.set(presetConnectionId ?? null);
  sshContainerHost.set(options.containerHost ?? null);
  sshConnectingId.set(null);
  sshSavedSearch.set("");

  const initialTarget = options.targetType ?? "ssh";
  if (options.containerHost && initialTarget === "remoteDocker") {
    const host = options.containerHost;
    const { username, password } = workspaceDockerScan.credentials(host);
    if (username !== host.username) connectionDockerScan.editCredentials(host, "username", username);
    if (password) connectionDockerScan.editCredentials(host, "password", password);
  }
  sshTargetType.set(initialTarget);
  sshConnectionModalOpen.set(true);

  void loadSshConfigHosts();
  const list = await loadSavedConnections();
  if (revision !== sshModalRevision || sshTargetType() !== initialTarget || !sshConnectionModalOpen()) return;
  if (options.sshConfigEntry) {
    sshConnectionView.set("new");
    fillFormFromSshConfig(options.sshConfigEntry);
    return;
  }

  if (options.containerHost && initialTarget === "remoteDocker") {
    sshConnectionView.set("new");
    void discoverDockerContainers();
    return;
  }

  if (presetConnectionId) {
    const match = list.find(conn => conn.id === presetConnectionId);
    if (match) {
      populateFormFromSavedConnection(match);
      sshConnectionView.set(options.edit || options.startWithForm ? "new" : "saved");
      return;
    }
  }

  if (initialTarget === "localDocker") void loadLocalDockerContainers();
  if (initialTarget === "wsl") void loadWslDistributions();
  const matchingSaved = list.filter(conn => savedConnectionTarget(conn) === initialTarget);
  sshConnectionView.set(
    matchingSaved.length > 0 && !options.edit && !options.startWithForm ? "saved" : "new",
  );
}

export function closeSshConnectionModal(): void {
  if (sshConnecting()) return;
  clearConfigLookupTimer();
  sshModalRevision++;
  connectionDockerScan.reset();
  sshConnectionModalOpen.set(false);
  sshConnectedCallback = null;
  pendingConnectBrowseOverride = null;
  const dismissed = sshDismissCallback;
  sshDismissCallback = null;
  dismissed?.();
  sshError.set("");
  sshNotice.set("");
}

export async function openRemoteFileBrowser(
  connectionId: string,
  initialPath?: string,
  options: OpenRemoteFileBrowserOptions = {},
): Promise<void> {
  const deviceId = options.deviceId ?? sshDeviceId();
  const openTicket = ++directoryRequestTicket;
  const revision = sshModalRevision;
  browserMode.set("ssh");
  browserTargetDeviceId.set(deviceId);
  browserTitle.set("");
  browserConfirmLabel.set("");
  browserReadOnly.set(false);
  browserSelectCallback = options.onSelect ?? null;
  browserPickerMode.set(Boolean(options.onSelect));
  browserConnectionId.set(connectionId);
  const saved = savedOn(deviceId).find(conn => conn.id === connectionId);
  const active = activeConfigOn(deviceId, connectionId);
  browserConnectionName.set(
    options.connectionName || saved?.name || active?.name || connectionId,
  );
  browserSshHost.set(
    options.sshHost || saved?.host || active?.host || "",
  );
  browserSelectDirectoriesOnly.set(options.selectDirectoriesOnly ?? true);
  browserFilter.set("");
  browserNewDirOpen.set(false);
  browserNewDirName.set("");
  browserRenamingEntry.set(null);
  browserRenameValue.set("");
  browserConfirmDeleteEntry.set(null);
  browserPendingRebind.set(null);
  browserEntries.set([]);
  browserError.set("");

  let startPath = initialPath ? normalizeRemotePath(initialPath) : "";
  if (!startPath) {
    const info = serverInfos()[connectionKey(deviceId, connectionId)] ?? (await refreshSshServerInfo(connectionId, deviceId));
    if (openTicket !== directoryRequestTicket || revision !== sshModalRevision) return;
    startPath = info?.homeDir?.trim() ? normalizeRemotePath(info.homeDir) : "/tmp";
  }
  const home = options.homePath ? normalizeRemotePath(options.homePath) : startPath;
  browserHomePath.set(home);
  browserCurrentPath.set(startPath);
  browserPathInput.set(startPath);
  remoteFileBrowserOpen.set(true);

  await loadRemoteDirectory(startPath);
}

/**
 * Opens the in-app directory browser against a runtime host's own filesystem
 * (fleet peer Desktop/CLI, or the target device from a browser/phone controller).
 */
export async function openHostFileBrowser(
  options: OpenHostFileBrowserOptions = {},
): Promise<void> {
  const target = (options.deviceId ?? deviceContext() ?? "").trim() || null;
  const device = target ? fleetDeviceById(target) : undefined;
  const displayName =
    options.deviceName?.trim() ||
    device?.name ||
    (fleetActive() ? target ?? "" : "");

  browserMode.set("host");
  browserTargetDeviceId.set(target);
  browserConnectionId.set(null);
  browserConnectionName.set(displayName);
  browserSshHost.set("");
  browserTitle.set(options.title?.trim() ?? "");
  browserConfirmLabel.set(options.confirmLabel?.trim() ?? "");
  browserReadOnly.set(Boolean(options.readOnly));
  browserSelectCallback = options.onSelect ?? null;
  browserPickerMode.set(Boolean(options.onSelect) || Boolean(options.readOnly));
  browserSelectDirectoriesOnly.set(options.selectDirectoriesOnly ?? !options.readOnly);
  browserFilter.set("");
  browserNewDirOpen.set(false);
  browserNewDirName.set("");
  browserRenamingEntry.set(null);
  browserRenameValue.set("");
  browserConfirmDeleteEntry.set(null);
  browserPendingRebind.set(null);
  browserEntries.set([]);
  browserError.set("");
  browserCurrentPath.set("");
  browserPathInput.set("");
  browserLoading.set(true);
  remoteFileBrowserOpen.set(true);

  const openTicket = ++directoryRequestTicket;
  const route = deviceRoute(target ?? "");
  const resolveHome = async (): Promise<string> => {
    try {
      const sysInfo = await invokeCommand<{ home_dir?: string; homeDir?: string }>(
        "get_system_info",
        {},
        route,
      );
      const rawHome = (sysInfo?.homeDir ?? sysInfo?.home_dir ?? "").trim();
      if (rawHome) return normalizeHostPath(rawHome);
    } catch {
      // Fall back to POSIX root if host system info is unavailable.
    }
    return "/";
  };

  const requested = options.initialPath?.trim() ? normalizeHostPath(options.initialPath) : "";
  if (requested) {
    browserHomePath.set(requested);
    browserCurrentPath.set(requested);
    browserPathInput.set(requested);
    const loaded = await loadRemoteDirectory(requested);
    if (loaded || options.readOnly || !remoteFileBrowserOpen()) return;
    // User typed a partial or non-existent path before pressing Browse: fall back to home.
    const fallbackHome = await resolveHome();
    if (!remoteFileBrowserOpen()) return;
    browserHomePath.set(fallbackHome);
    await loadRemoteDirectory(fallbackHome);
    return;
  }

  const home = await resolveHome();
  if (openTicket !== directoryRequestTicket || !remoteFileBrowserOpen()) return;
  browserHomePath.set(home);
  browserCurrentPath.set(home);
  browserPathInput.set(home);
  await loadRemoteDirectory(home);
}

export function closeRemoteFileBrowser(): void {
  directoryRequestTicket += 1;
  browserSelectCallback = null;
  browserPendingRebind.set(null);
  remoteFileBrowserOpen.set(false);
  browserError.set("");
}

export async function openPortForwardModal(
  connectionId: string,
  connectionName?: string,
  deviceId = sshDeviceId(),
): Promise<void> {
  stopPortForwardPolling();
  portForwardRevision++;
  portForwardSubmitting.set(false);
  portForwardBusyPort.set(null);
  portForwardDevice = deviceId;
  const saved = savedOn(deviceId).find(conn => conn.id === connectionId);
  portForwardConnectionId.set(connectionId);
  portForwardConnectionName.set(
    connectionName || saved?.name || activeConfigOn(deviceId, connectionId)?.name || connectionId,
  );
  portForwardError.set("");
  portForwardListError.set("");
  listeningPortsError.set("");
  portForwardRemoteHost.set("127.0.0.1");
  portForwardRemotePort.set("");
  portForwardLocalPort.set("");
  portForwardDescription.set("");
  portForwardExposeOnLan.set(false);
  portForwards.set([]);
  listeningPorts.set([]);
  portForwardModalOpen.set(true);

  portForwardPollTimer = setInterval(() => {
    if (!portForwardLoading()) void loadPortForwards(connectionId);
  }, 2000);
  await Promise.all([loadPortForwards(connectionId), detectRemoteListeningPorts(connectionId)]);
}

export function closePortForwardModal(): void {
  stopPortForwardPolling();
  portForwardRevision++;
  forwardListRequest++;
  listeningPortsRequest++;
  portForwardModalOpen.set(false);
  portForwardError.set("");
}

// ============================================================================
// Remote workspace liveness (backend-owned link supervision)
// ============================================================================
//
// The backend owns the link policy (`remote_ssh::link_supervisor`): activating a
// remote workspace asks it to `remote_workspace_ensure_connected`, which probes
// the transport, reconnects from the saved profile (vault password, key or
// agent) within its budget, re-activates the remote workspace and keeps a
// heartbeat on it. Progress arrives on `remote://link-state`; this surface only
// renders it. A link that needs credentials the vault does not hold comes back
// `failed { reason: auth_required }` and opens the credential prompt here, the
// one thing a backend cannot do on its own. A host without the command gets an
// explicit "update the host" state, never a client-side reconnect loop.

export type RemoteLinkState =
  | "checking"
  | "connected"
  | "reconnecting"
  | "offline"
  | "auth-required"
  | "host-outdated";

/** One `remote://link-state` payload (and the `link` of an ensure answer). */
export interface HostRemoteLink {
  connectionId: string;
  state: "checking" | "connected" | "reconnecting" | "failed" | "disconnected";
  attempt?: number;
  nextRetryMs?: number;
  reason?: "auth_required" | "profile_missing" | "unreachable" | "workspace_unavailable";
  detail?: string;
  revision?: number;
}

interface EnsureConnectedAnswer {
  link?: HostRemoteLink;
  activated?: boolean;
}

/** Liveness per device and connection id. */
export const remoteLinkStates = signal<Record<string, RemoteLinkState>>({});
/** Why a connection is offline, as the host said it. */
export const remoteLinkErrors = signal<Record<string, string>>({});
/** The reconnect attempt the host is on, per connection, while `reconnecting`. */
export const remoteLinkAttempts = signal<Record<string, number>>({});

interface ReconnectTarget {
  deviceId: string;
  workspaceId: string;
  connectionId: string;
  remotePath: string;
}

const ensureInFlight = new Map<string, Promise<boolean>>();
const linkRevisions = new Map<string, number>();
let pendingAuthReconnect: ReconnectTarget | null = null;
let linkEventsBound = false;

/** The SSH connection id of a remote workspace. */
export function resolvedConnectionIdOf(ws: WorkspaceRecord | null): string | null {
  if (!ws || !isRemoteWorkspace(ws)) return null;
  const direct = ws.connectionId?.trim();
  return direct || null;
}

function linkStateKeyOf(ws: WorkspaceRecord | null): string | null {
  const id = resolvedConnectionIdOf(ws);
  return id ? connectionKey(ws?.deviceId ?? deviceContext(), id) : null;
}

function clearLinkKey(key: string): void {
  if (key in remoteLinkStates()) {
    remoteLinkStates.update(prev => {
      const { [key]: _dropped, ...rest } = prev;
      return rest;
    });
  }
  if (key in remoteLinkErrors()) {
    remoteLinkErrors.update(prev => {
      const { [key]: _dropped, ...rest } = prev;
      return rest;
    });
  }
  if (key in remoteLinkAttempts()) {
    remoteLinkAttempts.update(prev => {
      const { [key]: _dropped, ...rest } = prev;
      return rest;
    });
  }
}

function setLinkState(connectionId: string, state: RemoteLinkState, error?: string, attempt?: number): void {
  remoteLinkStates.update(prev => (prev[connectionId] === state ? prev : { ...prev, [connectionId]: state }));
  remoteLinkErrors.update(prev => {
    if (error) return prev[connectionId] === error ? prev : { ...prev, [connectionId]: error };
    if (!(connectionId in prev)) return prev;
    const { [connectionId]: _dropped, ...rest } = prev;
    return rest;
  });
  remoteLinkAttempts.update(prev => {
    if (state === "reconnecting" && attempt) return prev[connectionId] === attempt ? prev : { ...prev, [connectionId]: attempt };
    if (!(connectionId in prev)) return prev;
    const { [connectionId]: _dropped, ...rest } = prev;
    return rest;
  });
  if (state === "connected" || state === "offline") {
    connectionStatuses.update(prev => ({
      ...prev,
      [connectionId]: state === "connected" ? "connected" : "error",
    }));
  }
}

/** The link state of a remote workspace, or null for a local one (or one not checked yet). */
export function remoteLinkStateOf(ws: WorkspaceRecord | null): RemoteLinkState | null {
  const key = linkStateKeyOf(ws);
  if (!key) return null;
  return remoteLinkStates()[key] ?? null;
}

/** The reconnect attempt the host reports for a remote workspace, or 0. */
export function remoteLinkAttemptOf(ws: WorkspaceRecord | null): number {
  const key = linkStateKeyOf(ws);
  if (!key) return 0;
  return remoteLinkAttempts()[key] ?? 0;
}

/** The link error detail reported for a remote workspace, or empty string. */
export function remoteLinkErrorOf(ws: WorkspaceRecord | null): string {
  const key = linkStateKeyOf(ws);
  if (!key) return "";
  return remoteLinkErrors()[key] ?? "";
}

function targetFor(ws: WorkspaceRecord, connectionId: string): ReconnectTarget {
  return {
    deviceId: ws.deviceId ?? deviceContext(),
    workspaceId: ws.id,
    connectionId,
    remotePath: normalizeRemotePath(ws.rootPath),
  };
}

/** Renders one host link state; stale revisions (an older event after a newer answer) are ignored. */
function applyHostLink(deviceId: string, link: HostRemoteLink | undefined, target?: ReconnectTarget): void {
  if (!link?.connectionId) return;
  const id = connectionKey(deviceId, link.connectionId);
  if (typeof link.revision === "number") {
    const seen = linkRevisions.get(id) ?? 0;
    if (link.revision < seen) return;
    linkRevisions.set(id, link.revision);
  }
  switch (link.state) {
    case "checking":
      if (remoteLinkStates()[id] !== "connected") setLinkState(id, "checking");
      return;
    case "connected":
      setLinkState(id, "connected");
      return;
    case "reconnecting":
      setLinkState(id, "reconnecting", undefined, link.attempt);
      return;
    case "disconnected":
      setLinkState(id, "offline", "The connection was closed.");
      // A deliberate disconnect is not an error on the host's row.
      connectionStatuses.update(prev => ({ ...prev, [id]: "disconnected" }));
      return;
    case "failed":
      if (link.reason === "auth_required") {
        setLinkState(id, "auth-required", link.detail);
        const activeWs = activeWorkspace();
        const reconnect =
          target
            ? { ...target, connectionId: link.connectionId }
            : linkStateKeyOf(activeWs) === id && activeWs
              ? targetFor(activeWs, link.connectionId)
              : null;
        if (reconnect) void promptForLinkCredentials(reconnect);
        return;
      }
      setLinkState(id, "offline", link.detail);
      return;
  }
}

async function promptForLinkCredentials(target: ReconnectTarget): Promise<void> {
  const { deviceId, connectionId } = target;
  const busy = () => authPromptOpen() || (sshConnectionModalOpen() && sshDeviceId() !== deviceId);
  if (busy()) return;
  // A split pane can need credentials for a different device. Its read must
  // not replace the connection list being edited in the foreground.
  let profiles = savedOn(deviceId);
  if (!profiles.length) {
    profiles = await readSavedConnections(deviceId).catch(() => []);
  }
  if (busy() || remoteLinkStates()[connectionKey(deviceId, connectionId)] !== "auth-required") return;
  const canonical = canonicalSshConnectionId(connectionId);
  const conn = profiles.find(row => row.id === connectionId || canonicalSshConnectionId(row.id) === canonical);
  if (conn) openAuthPrompt(conn, deviceId, target);
}

function bindLinkEvents(): void {
  if (linkEventsBound) return;
  linkEventsBound = true;
  listenEvent<HostRemoteLink>("remote://link-state", (payload, meta) => {
    applyHostLink(meta.origin, payload);
  });
  // Missed events (a slow client, a restarted backend): read the host's current links again.
  listenEvent("backend://events-dropped", (_payload, meta) => {
    if (meta.origin && meta.origin !== deviceContext()) return;
    void rehydrateLinkStates(deviceContext());
  });
}

async function rehydrateLinkStates(deviceId: string): Promise<void> {
  let links: HostRemoteLink[];
  try {
    links = await invokeCommand<HostRemoteLink[]>("remote_workspace_link_states", {}, deviceRoute(deviceId));
  } catch {
    // The next ensure (activation or Reconnect) answers with the state anyway.
    return;
  }
  if (!Array.isArray(links)) return;
  // A restarted backend numbers its states from 1 again.
  for (const key of linkRevisions.keys()) {
    if (!deviceId || key.startsWith(`${deviceId}/`)) linkRevisions.delete(key);
  }
  for (const link of links) applyHostLink(deviceId, link);
}

async function requestEnsureConnected(
  target: ReconnectTarget,
  activate: boolean,
): Promise<boolean> {
  bindLinkEvents();
  const stateKey = connectionKey(target.deviceId, target.connectionId);
  if (remoteLinkStates()[stateKey] !== "connected") setLinkState(stateKey, "checking");
  let answer: EnsureConnectedAnswer;
  try {
    answer = await invokeCommand<EnsureConnectedAnswer>("remote_workspace_ensure_connected", {
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      connectionId: target.connectionId,
      remotePath: target.remotePath,
      activate,
    }, deviceRoute(target.deviceId));
  } catch (error) {
    const detail = errorMessage(error);
    if (/remote_workspace_not_remote/i.test(detail)) {
      // Local workspaces never have a remote SSH transport; clear any stale link state.
      clearLinkKey(stateKey);
      return true;
    }
    setLinkState(stateKey, "offline", detail);
    return false;
  }
  applyHostLink(target.deviceId, answer?.link, target);
  const resolvedKey = connectionKey(target.deviceId, answer?.link?.connectionId || target.connectionId);
  return answer?.link?.state === "connected" && remoteLinkStates()[resolvedKey] === "connected";
}

/**
 * Makes sure the transport behind a remote workspace is up. Local workspaces
 * pass straight through. Concurrent calls for the same connection share one request.
 */
export function ensureRemoteConnected(
  ws: WorkspaceRecord | null,
  options: { activate?: boolean } = {},
): Promise<boolean> {
  if (!ws || !isRemoteWorkspace(ws)) return Promise.resolve(true);
  const connectionId = resolvedConnectionIdOf(ws);
  if (!connectionId) return Promise.resolve(true);
  const target = targetFor(ws, connectionId);
  const key = connectionKey(target.deviceId, connectionId);
  const running = ensureInFlight.get(key);
  if (running) return running;
  const flight = requestEnsureConnected(target, options.activate !== false).finally(() => {
    ensureInFlight.delete(key);
  });
  ensureInFlight.set(key, flight);
  return flight;
}

/** After the credential prompt connected: the host activates the workspace it was restoring. */
async function activateReconnectedWorkspace(target: ReconnectTarget, connectionId: string): Promise<void> {
  await requestEnsureConnected({ ...target, connectionId }, true);
  if (connectionId !== target.connectionId && remoteLinkStates()[connectionKey(target.deviceId, connectionId)] === "connected") {
    setLinkState(connectionKey(target.deviceId, target.connectionId), "connected");
  }
}

/** The workspace's Reconnect action: ask the host again, or the user when it needs credentials. */
export async function retryRemoteWorkspace(ws: WorkspaceRecord | null = activeWorkspace()): Promise<boolean> {
  if (!ws || !isRemoteWorkspace(ws)) return true;
  const connectionId = resolvedConnectionIdOf(ws);
  if (connectionId && remoteLinkStateOf(ws) === "auth-required") {
    await promptForLinkCredentials(targetFor(ws, connectionId));
    return false;
  }
  return ensureRemoteConnected(ws);
}

// Activation is the moment the desktop checks a remote workspace's link.
onWorkspaceChanged(() => {
  const ws = activeWorkspace();
  if (!ws) return;
  void ensureRemoteConnected(ws);
});

