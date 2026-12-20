// Typed access to the desktop backend.
//
// Wire shapes follow the existing Web UI service API: every command receives one
// `request` object, sessions use `workspace_id`, workspace and file commands use
// `workspaceId`. Keep those names as they are; they are the host contract.

import {
  backendConnection,
  entryDeviceId,
  fleetActive,
  invokeCommand,
  invokeDesktopPaste,
  invokeRawCommand,
  settleFleetHandshake,
  type InvokeCommandOptions,
} from "./bridge";

export interface WorkspaceRecord {
  id: string;
  /** Owner of a fleet workspace, including a session in the secondary pane. */
  deviceId?: string;
  name?: string;
  rootPath: string;
  workspaceKind?: string;
  connectionId?: string;
  connectionName?: string;
  sshHost?: string;
  iconGlyph?: string;
  identity?: { avatar?: string | null } | null;
  directoryUnavailable?: boolean;
  lastAccessed?: number;
}

export interface SessionSummary {
  sessionId: string;
  sessionName: string;
  customMetadata?: { importedFrom?: string; externalHistoryMode?: string };
  createdAt?: number;
  /** Real Rust `SessionMetadata.lastActiveAt` timestamp (ms). */
  lastActiveAt?: number;
  /** Normalized / legacy activity timestamp (ms). */
  lastUpdated?: number;
  messageCount?: number;
  workspaceId?: string;
  /** Real Rust `SessionMetadata.status` (`"active" | "archived" | "completed"`). */
  status?: string;
  /** Normalized archive status (`"archived"` or `"active"`). */
  persistedStatus?: string;
  /** The model the session is bound to, as the catalog names it. */
  modelName?: string;
  /** Active binding. In an ACP conversation earlier turns may have different authors. */
  agentType?: string;
  /** The host's unread receipt (`completed` / `error` / `interrupted`). */
  unreadCompletion?: string;
  /** Host-derived: the session holds a result nobody has looked at yet. */
  unread?: boolean;
  /** Host-derived: that unread result is a failed turn. */
  failed?: boolean;
  /** The device that owns the session (fleet index rows); absent from a single host's catalogue. */
  deviceId?: string;
  /** Ecosystem that supplied this read-only session history, when imported. */
  importedSource?: string;
}

/**
 * Normalizes a `SessionMetadata` row from either the real Rust backend
 * (`status`, `lastActiveAt`) or legacy/test fixtures (`persistedStatus`,
 * `lastUpdated`) so every surface reads consistent fields.
 */
export function normalizeSessionSummary(raw: SessionSummary): SessionSummary {
  const record = raw as SessionSummary & Record<string, unknown>;
  const custom = record.customMetadata && typeof record.customMetadata === "object"
    ? record.customMetadata as Record<string, unknown>
    : record.custom_metadata && typeof record.custom_metadata === "object"
      ? record.custom_metadata as Record<string, unknown>
      : undefined;
  const importedSource =
    (typeof raw.importedSource === "string" && raw.importedSource.trim()) ||
    (typeof custom?.importedFrom === "string" && custom.importedFrom.trim()) ||
    undefined;
  const status = typeof raw.status === "string" ? raw.status : undefined;
  const persistedStatus =
    typeof raw.persistedStatus === "string"
      ? raw.persistedStatus
      : status === "archived"
        ? "archived"
        : status
          ? "active"
          : undefined;
  const lastActiveAt =
    typeof raw.lastActiveAt === "number" && Number.isFinite(raw.lastActiveAt)
      ? raw.lastActiveAt
      : typeof raw.lastUpdated === "number" && Number.isFinite(raw.lastUpdated)
        ? raw.lastUpdated
        : undefined;
  return {
    ...raw,
    ...(custom ? { customMetadata: custom } : {}),
    ...(importedSource ? { importedSource } : {}),
    ...(persistedStatus !== undefined ? { persistedStatus } : {}),
    ...(lastActiveAt !== undefined
      ? {
          lastActiveAt,
          lastUpdated:
            typeof raw.lastUpdated === "number" && Number.isFinite(raw.lastUpdated)
              ? raw.lastUpdated
              : lastActiveAt,
        }
      : {}),
  };
}

export interface SessionPage {
  sessions: SessionSummary[];
  totalTopLevelCount: number;
  loadedTopLevelCount: number;
  nextCursor?: string;
  hasMore: boolean;
  /** Per-session activity facts; `unread` / `failed` are absent on older hosts. */
  activities?: Array<{ sessionId?: string; unread?: boolean; failed?: boolean }>;
  discoverySources?: string[];
  discoveryWarnings?: string[];
  discoveryDiagnostics?: Array<{ ecosystemId: string; code: string }>;
  discoveryPending?: boolean;
  discoveryRefreshed?: boolean;
  catalogQuery?: { source?: string };
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size?: number;
  children?: WorkspaceEntry[];
}

export interface TerminalSession {
  id: string;
  name?: string;
  workspaceId?: string;
}

export const getOpenedWorkspaces = () => invokeCommand<WorkspaceRecord[]>("get_opened_workspaces");

/**
 * The host's workspace navigator (view models, wave 4): opened and recent lists
 * already deduplicated, and the workspace a surface should show. `selection`
 * says why: the caller's own (`kept`), the host's current (`host_current`), the
 * first opened one that the caller should make active (`first_opened`), or
 * nothing opened (`none`, with the recent workspace to reopen).
 */
export interface WorkspaceNavigatorView {
  opened: WorkspaceRecord[];
  recent: WorkspaceRecord[];
  selectedId: string | null;
  selection: "kept" | "host_current" | "first_opened" | "none";
  reopenCandidateId?: string;
}

export const getWorkspaceNavigator = (selectedId: string | null) =>
  invokeCommand<WorkspaceNavigatorView>("get_workspace_navigator", selectedId ? { selectedId } : {});

export const openWorkspace = (rootPath: string, route?: InvokeCommandOptions) =>
  invokeCommand<WorkspaceRecord>("open_workspace", { path: rootPath }, route);

export const setActiveWorkspace = (workspaceId: string) =>
  invokeCommand<unknown>("set_active_workspace", { workspaceId });

/** The workspace the host has active now, or `null` when none is. */
export const getCurrentWorkspace = () =>
  invokeCommand<WorkspaceRecord | null>("get_current_workspace", {});

/** Reopens a recent workspace by its id, as the desktop's `switchWorkspace` does. */
export const openWorkspaceById = (record: { id: string }) =>
  invokeCommand<WorkspaceRecord>("open_workspace", { workspaceId: record.id });

export const removeRecentWorkspace = (workspaceId: string) =>
  invokeCommand<unknown>("remove_recent_workspace", { workspaceId });

export const updateWorkspaceInfo = (workspaceId: string, name: string, route?: InvokeCommandOptions) =>
  invokeCommand<WorkspaceRecord>("update_workspace_info", { workspaceId, name }, route);

export const revealInExplorer = (path: string, workspaceId?: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("reveal_in_explorer", {
    path,
    ...(workspaceId ? { workspaceId } : {}),
  }, route);

export const listSessions = async (
  workspaceId: string,
  limit: number,
  cursor?: string,
  options?: { target?: string; refreshExternalDiscovery?: boolean; source?: string },
): Promise<SessionPage> => {
  const page = await invokeCommand<SessionPage>(
    "list_persisted_sessions_page",
    {
      workspace_id: workspaceId,
      limit,
      ...(cursor ? { cursor } : {}),
      ...(options?.refreshExternalDiscovery ? { refresh_external_discovery: true } : {}),
      ...(options?.source ? { query: { workspaceId, ordering: "updated", source: options.source } } : {}),
    },
    options,
  );
  // The host derives each row's read state; an older host only has the raw
  // receipt on the row, which says the same thing without the split.
  const attention = new Map<string, { unread?: boolean; failed?: boolean }>();
  for (const activity of Array.isArray(page?.activities) ? page.activities : []) {
    if (activity?.sessionId) attention.set(activity.sessionId, activity);
  }
  return {
    ...page,
    sessions: Array.isArray(page?.sessions)
      ? page.sessions.map(raw => {
          const row = normalizeSessionSummary(raw);
          const host = attention.get(row.sessionId);
          const receipt = typeof row.unreadCompletion === "string" && row.unreadCompletion ? row.unreadCompletion : "";
          return {
            ...row,
            unread: typeof host?.unread === "boolean" ? host.unread : Boolean(receipt),
            failed: typeof host?.failed === "boolean" ? host.failed : receipt === "error",
          };
        })
      : [],
  };
};

/** `limit` keeps the newest N turns, the tail window the desktop opens a session with. */
// Transcript view (logic batch 4): the host projects persisted turns once for
// every client (`get_session_transcript_view`); mobile and bots read the same
// projection as `ChatMessage`. Field names are the wire's.
export interface TranscriptImage {
  name: string;
  dataUrl?: string;
  /** Host path of an attachment recorded without pixels; only this host can read it. */
  imagePath?: string;
}

export interface TranscriptToolView {
  subagentSessionId?: string;
  ptcToolCounts?: Record<string, number>;
  id: string;
  name: string;
  input?: unknown;
  inputPreview?: string;
  status: string;
  interruptionReason?: string;
  success?: boolean;
  error?: string;
  result?: unknown;
  resultForAssistant?: string;
  /** A summary read shortened this result; `toolDetailStore` reads it whole when the card opens. */
  detailOmitted?: boolean;
  /** Lines an edit or write changes, counted by the host when `input` is a preview. */
  diffStats?: { added: number; removed: number };
  durationMs?: number;
  startMs?: number;
  plan?: { file_path?: string; filePath?: string; name: string; overview?: string };
  subagentModelId?: string;
  subagentModelDisplayName?: string;
  /** What a subagent this call started did; never the parent's own answer. */
  subagentItems?: TranscriptItemView[];
}

export type TranscriptItemView =
  | { kind: "text"; id: string; roundIndex: number; text: string }
  | { kind: "thinking"; id: string; roundIndex: number; text: string; reasoningKind?: "reasoning" | "summary" }
  | { kind: "tool"; roundIndex: number; tool: TranscriptToolView };

export interface TranscriptTurnFileChange {
  filePath: string;
  linesAdded: number;
  linesRemoved: number;
  /** `create`, `modify`, `delete`, or `rename`. */
  changeKind: string;
  operationId?: string;
}

export interface TranscriptPublishedFigure {
  uri: string;
  contentBytes?: number;
  inspectionDeferred?: boolean;
  /** Sent only in a scoped read of this figure. */
  source?: string;
  /** Checked data sealed with the scope and revision of source. */
  bindings?: unknown;
  bindingRefreshSupported?: boolean;
  bindingRefresh?: { name: string; turnId: string; value: unknown };
}

export interface TranscriptTurnView {
  turnId: string;
  agentType?: string;
  turnIndex: number;
  /** `user_dialog` or `manual_compaction`. */
  kind: string;
  /** `active`, `done`, `failed` or `cancelled`. */
  status: string;
  /** The host persisted a terminal status; the live stream may give way to this record. */
  settled: boolean;
  user: { id: string; text: string; timestampMs: number; images?: TranscriptImage[]; composerPresentation?: unknown };
  items: TranscriptItemView[];
  error?: string;
  errorDetail?: Record<string, unknown>;
  effectiveModel?: string;
  durationMs?: number;
  /**
   * Model timing for the footer's rate metrics, when the host recorded it.
   * Additive: an older host omits it and the footer degrades to hidden fields.
   * `ttftMs` is the first model round's time to first token; `modelTimeMs` is
   * the sum of model request durations (the rate denominator), omitted when a
   * round retried or lacks usable timing.
   */
  timing?: { ttftMs?: number; modelTimeMs?: number };
  startTimeMs: number;
  assistantTimestampMs: number;
  tokenUsage?: { inputTokens: number; outputTokens?: number; cachedTokens?: number; totalTokens: number };
  recovery?: { status: string; executionGeneration: number };
  /** Net file changes recorded by the turn's snapshots (empty when no files changed). */
  fileChanges?: TranscriptTurnFileChange[];
  publishedFigures?: TranscriptPublishedFigure[];
}

export interface TranscriptPromptSuggestion {
  sourceTurnId: string;
  suggestion: string;
}

export type ExternalTranscriptHistory =
  | { kind: "source"; ecosystemId: string; sourceStatus?: string; viewedTurnId?: string; incomplete: boolean }
  | { kind: "branch"; ecosystemId: string; sourceSessionId: string };

export interface TranscriptContextUsage {
  used: number;
  max: number | null;
}

export interface SessionTranscriptView {
  agentType?: string;
  isSubagent?: boolean;
  /** Last measured context size, when the session owner has a persisted reading. */
  contextUsage?: TranscriptContextUsage;
  externalHistory?: ExternalTranscriptHistory;
  sessionId: string;
  /**
   * `full` replaces the held turns; `after` keeps them through `keptThroughIndex`
   * and appends; `before` returns an older page strictly before the caller's
   * `beforeTurnIndex` to prepend without touching the tail cursor.
   */
  mode: "full" | "after" | "before";
  keptThroughIndex?: number;
  turns: TranscriptTurnView[];
  cursor?: string;
  hasEarlier: boolean;
  /**
   * Last persisted next-input suggestion when it still applies to the latest
   * completed turn. A host older than this field omits it.
   */
  promptSuggestion?: TranscriptPromptSuggestion;
  /**
   * The turn running right now, as the host's runtime journal projected it: the
   * live `agentic://*` events so far and the delivery position they reached. A
   * host older than this field omits it, and so does one with nothing running.
   */
  runningTurn?: RunningTurnSnapshot;
}

/** A running turn's replayable events (`get_session_transcript_view` `runningTurn`). */
export interface RunningTurnSnapshot {
  sessionId: string;
  streamId: string;
  cursor: number;
  activeTurnId?: string | null;
  events: Array<{ eventName: string; payload: unknown }>;
}

export const getSessionTranscriptView = (
  sessionId: string,
  workspaceId: string,
  limit?: number,
  cursor?: string,
  beforeTurnIndex?: number,
  options?: InvokeCommandOptions & { refreshExternalHistory?: boolean },
) =>
  invokeCommand<SessionTranscriptView>("get_session_transcript_view", {
    session_id: sessionId,
    workspace_id: workspaceId,
    ...(limit ? { limit } : {}),
    ...(cursor ? { cursor } : {}),
    ...(beforeTurnIndex !== undefined ? { before_turn_index: beforeTurnIndex } : {}),
    // A read after a cursor answers the turn that just settled, whose cards may
    // be open: it stays whole. Everything older is history to summarize.
    ...(cursor ? {} : { tool_detail: "summary" }),
    ...(options?.refreshExternalHistory ? { refresh_external_history: true } : {}),
  }, options);

/** Reads the owner metadata for a session whose fleet row only carries a summary. */
export const loadPersistedSessionMetadata = (sessionId: string, workspaceId: string, options?: InvokeCommandOptions) =>
  invokeCommand<SessionSummary | null>("load_persisted_session_metadata", {
    session_id: sessionId,
    workspace_id: workspaceId,
  }, options);

export interface SessionLineageEntry {
  sessionId: string;
  sessionName?: string;
  agentType?: string;
  createdAtMs?: number;
  status?: string;
  activeTurnId?: string;
  parentSessionId?: string;
  parentToolCallId?: string;
  subagentType?: string;
  agentId?: string;
  workspaceId?: string;
  workspacePath?: string;
  remoteConnectionId?: string;
  remoteSshHost?: string;
  unreadCompletion?: string;
  needsUserAttention?: string;
}

export interface SessionLineageSnapshot {
  rootSessionId?: string;
  anchorSessionId?: string;
  entries?: SessionLineageEntry[];
  sessions?: SessionLineageEntry[];
}

export const getSessionLineage = (
  sessionId: string,
  workspaceId?: string | null,
  options?: InvokeCommandOptions,
) =>
  invokeCommand<SessionLineageSnapshot | null>(
    "get_session_lineage",
    {
      session_id: sessionId,
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
      workspace_path: "",
    },
    options,
  );

export interface OperationDiffResult {
  filePath: string;
  originalContent: string;
  modifiedContent: string;
  anchorLine?: number;
}

export const getOperationDiff = (params: {
  sessionId: string;
  filePath: string;
  operationId?: string;
  workspaceId?: string;
  workspacePath?: string;
}) =>
  invokeCommand<OperationDiffResult>("get_operation_diff", {
    sessionId: params.sessionId,
    filePath: params.filePath,
    ...(params.operationId ? { operationId: params.operationId } : {}),
    ...(params.workspaceId ? { workspace_id: params.workspaceId } : {}),
    ...(params.workspacePath ? { workspace_path: params.workspacePath } : {}),
  });

export const getConfigs = (paths: string[]) => invokeCommand<Record<string, unknown>>("get_configs", { paths });

/** One config path; `optional` tolerates a path an older or newer host lacks. */
export const getConfig = (path: string, optional = false, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("get_config", {
    path,
    ...(optional ? { skipRetryOnNotFound: true } : {}),
  }, route);

export const getModelApiSettings = (path: "media" | "ai.default_models", route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("get_config", { path, modelApiSettings: true }, route);

export const setConfig = (path: string, value: unknown, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("set_config", { path, value }, route);

export interface ImageProviderPreset {
  id: string;
  label: string;
  endpoint_required: boolean;
  model_required: boolean;
  model_example: string;
  client_id_required: boolean;
  access_token_required: boolean;
  fields: string[];
  available: boolean;
}

export const getImageGenerationProviders = (route?: InvokeCommandOptions) =>
  invokeCommand<ImageProviderPreset[]>("get_image_generation_providers", {}, route);

export interface ImageServiceConfig {
  id: string;
  name: string;
  enabled: boolean;
  dialect: "openai_images" | "dashscope_native" | "chatgpt_codex";
  base_url: string;
  request_url?: string;
  provider?: { id: string; endpoint?: string; client_id?: string };
  model_name: string;
  api_key: string;
  auth?: { type: string; provider?: string; account_id?: string };
  params?: {
    size?: string;
    n?: number;
    negative_prompt?: string;
    quality?: string;
    background?: string;
    output_format?: string;
    watermark?: boolean;
    prompt_extend?: boolean;
    seed?: number;
    num_inference_steps?: number;
    guidance_scale?: number;
    aspect_ratio?: string;
    resolution?: string;
  };
  custom_headers?: Record<string, string>;
  custom_headers_mode?: string;
  skip_ssl_verify?: boolean;
}

export interface MediaConfig {
  image_services: ImageServiceConfig[];
  default_image_service?: string | null;
}

export const setImageGenerationConfig = (value: MediaConfig, expectedMedia: MediaConfig, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("set_config", { path: "media", value, expectedMedia }, route);

export const testImageGenerationService = (service: ImageServiceConfig, route?: InvokeCommandOptions) =>
  invokeCommand<{
    success: boolean;
    message?: string | null;
    mime?: string | null;
    image_base64?: string | null;
    error_kind?: string | null;
  }>("test_image_generation_service", { service }, route);

async function withEntryConfig(readOrWrite: (route?: InvokeCommandOptions) => Promise<unknown>): Promise<unknown> {
  const connection = backendConnection();
  await settleFleetHandshake();
  if (backendConnection() !== connection) throw new Error("The settings connection changed.");
  if (!fleetActive()) return readOrWrite();
  const target = entryDeviceId();
  if (!target) throw new Error("The connection has no entry device for preferences.");
  return readOrWrite({ target });
}

/** Controller preferences follow the entry while Settings is scoped to a peer. */
export function getEntryConfig(path: string): Promise<unknown> {
  return withEntryConfig(route => getConfig(path, true, route));
}

export function setEntryConfig(path: string, value: unknown): Promise<unknown> {
  return withEntryConfig(route => setConfig(path, value, route));
}

export const getFileTree = (workspaceId: string, path: string, maxDepth: number, route?: InvokeCommandOptions) =>
  invokeCommand<WorkspaceEntry[]>("get_file_tree", { workspaceId, path, max_depth: maxDepth }, route);

/** One directory's children, the call the file explorer makes while the tree grows. */
export const getDirectoryChildren = (workspaceId: string, path: string, route?: InvokeCommandOptions) =>
  invokeCommand<WorkspaceEntry[]>("explorer_get_children", { workspaceId, path }, route);

export const createWorkspaceFile = (workspaceId: string, path: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("create_file", { workspaceId, path }, route);

export const createWorkspaceDirectory = (workspaceId: string, path: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("create_directory", { workspaceId, path }, route);

export const deleteWorkspaceFile = (workspaceId: string, path: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("delete_file", { workspaceId, path }, route);

export const deleteWorkspaceDirectory = (workspaceId: string, path: string, recursive = true, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("delete_directory", { workspaceId, path, recursive }, route);

export const renameWorkspaceFile = (workspaceId: string, oldPath: string, newPath: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("rename_file", { workspaceId, oldPath, newPath }, route);

export interface PasteFilesResult {
  successCount: number;
  failedFiles: Array<{ path: string; error: string }>;
  directoryCount?: number;
}

/** A native clipboard intent always enters through the captured controller. */
export function pasteWorkspaceFiles(
  connection: ReturnType<typeof backendConnection>,
  workspaceId: string,
  sourcePaths: string[],
  targetDirectory: string,
  destination: { transfer: boolean; targetDeviceId?: string; transferId?: string },
) {
  return invokeDesktopPaste<PasteFilesResult>(
    connection,
    destination.transfer ? "paste_controller_files" : "paste_files",
    destination.transfer
      ? { workspaceId, sourcePaths, targetDirectory, targetDeviceId: destination.targetDeviceId, transferId: destination.transferId }
      : { workspaceId, sourcePaths, targetDirectory, isCut: false, controllerLocal: false },
  );
}

/**
 * Pastes workspace files/folders on the target workspace owner. When `sourceDeviceId`
 * belongs to another fleet device, the target runtime streams the source files and nested
 * directories directly from that peer over EasyTier Link in a single hop.
 */
export function pasteFleetWorkspaceFiles(
  workspaceId: string,
  sourcePaths: string[],
  targetDirectory: string,
  options: {
    sourceDeviceId?: string;
    sourceWorkspaceId?: string;
    transferId?: string;
    isCut?: boolean;
  },
  route?: InvokeCommandOptions,
) {
  return invokeCommand<PasteFilesResult>(
    "paste_files",
    {
      workspaceId,
      sourcePaths,
      targetDirectory,
      isCut: Boolean(options.isCut),
      controllerLocal: false,
      ...(options.sourceDeviceId ? { sourceDeviceId: options.sourceDeviceId } : {}),
      ...(options.sourceWorkspaceId ? { sourceWorkspaceId: options.sourceWorkspaceId } : {}),
      ...(options.transferId ? { transferId: options.transferId } : {}),
    },
    route,
  );
}

export interface StagedControllerImage {
  sourcePath: string;
  name: string;
  mimeType: string;
  fileSize: number;
  width?: number;
  height?: number;
  imagePath?: string;
  dataUrl?: string;
}

export interface StagedControllerFile {
  sourcePath: string;
  name: string;
  path: string;
  relativePath?: string;
  isDirectory: boolean;
  sizeBytes: number;
  mimeType?: string;
  staged: boolean;
}

export interface StageControllerAttachmentsResponse {
  images: StagedControllerImage[];
  files: StagedControllerFile[];
  failed: Array<{ path: string; error: string }>;
}

/**
 * Stages controller-local files, folders, or images for a composer session on
 * either the local workspace (zero-copy metadata verification) or a fleet peer /
 * remote SSH/Docker workspace (inline images + chunked runtime attachment upload).
 */
export function stageControllerAttachments(
  connection: ReturnType<typeof backendConnection>,
  request: {
    sourcePaths: string[];
    workspaceId: string;
    targetDeviceId?: string;
    transferId?: string;
  },
) {
  return invokeDesktopPaste<StageControllerAttachmentsResponse>(
    connection,
    "stage_controller_attachments",
    request,
  );
}

/**
 * Workspace search. `search_files` streams its progress through events and
 * returns the rows this call already has; the scene renders those and does not
 * wait for a completion event it has no index lifecycle for. With
 * `searchContent` the same command also matches inside files and reports the
 * line and its surrounding preview.
 */
export const searchWorkspaceFiles = (
  workspaceId: string,
  pattern: string,
  options: {
    searchContent?: boolean;
    caseSensitive?: boolean;
    useRegex?: boolean;
    wholeWord?: boolean;
    maxResults?: number;
  } = {},
  route?: InvokeCommandOptions,
) =>
  invokeCommand<unknown[]>("search_files", {
    workspaceId,
    pattern,
    searchContent: options.searchContent === true,
    searchId: `nsh-files-${Date.now()}`,
    caseSensitive: options.caseSensitive === true,
    useRegex: options.useRegex === true,
    wholeWord: options.wholeWord === true,
    ...(options.maxResults ? { maxResults: options.maxResults } : {}),
  }, route);


export const readFileContent = (workspaceId: string, filePath: string, encoding?: string, route?: InvokeCommandOptions) =>
  invokeCommand<string>("read_file_content", {
    ...(workspaceId ? { workspaceId } : {}),
    filePath,
    ...(encoding ? { encoding } : {}),
  }, route);

export interface GitFileStatus {
  path: string;
  status: string;
  index_status?: string | null;
  workdir_status?: string | null;
}

export interface GitStatus {
  changed_file_count?: number;
  staged: GitFileStatus[];
  unstaged: GitFileStatus[];
  untracked: string[];
  conflicts?: string[];
  current_branch: string;
  ahead: number;
  behind: number;
  /**
   * The backend's stable hash of the whole status (hex string). Older hosts
   * do not send it; compare through `sameGitStatus`.
   */
  fingerprint?: string;
}

/**
 * Whether two status reads describe the same repository state: by fingerprint
 * when both carry one, by content otherwise (a host that predates fingerprints).
 */
export function sameGitStatus(a: GitStatus | null | undefined, b: GitStatus | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (typeof a.fingerprint === "string" && typeof b.fingerprint === "string") {
    return a.fingerprint === b.fingerprint;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The repository state under the workspace root; a plain directory answers `null`. */
export const getGitStatus = (workspaceId: string, repositoryPath: string, route?: InvokeCommandOptions) =>
  invokeCommand<GitStatus | null>("git_get_status", { workspaceId, repositoryPath }, route);

/** A unified diff for one file (or the whole tree when `files` is absent). */
export const getGitDiff = (
  workspaceId: string,
  repositoryPath: string,
  params: { files?: string[]; staged?: boolean; reviewSafe?: boolean },
  route?: InvokeCommandOptions,
) => invokeCommand<string>("git_get_diff", { workspaceId, repositoryPath, params }, route);

/**
 * A shell the host discovered. `type` is the host's debug name for its shell enum
 * (`Zsh`, or `Custom("nushell")`), and `id` is the stable id a session is created
 * from, which is why `terminal_create` is given the id.
 */
export interface TerminalShell {
  /** Empty on older desktop hosts that support selection by type only. */
  id: string;
  name: string;
  type: string;
  path: string;
  version?: string | null;
  available?: boolean;
}

export const listTerminalShells = async (route?: InvokeCommandOptions): Promise<TerminalShell[]> => {
  const rows = await invokeCommand<Array<Record<string, unknown>>>("terminal_get_shells", undefined, route);
  return (Array.isArray(rows) ? rows : []).map((row, index) => ({
    id: String(row?.id ?? row?.shellId ?? row?.shell_id ?? ""),
    name: String(row?.name ?? ""),
    type: String(row?.shellType ?? row?.shell_type ?? row?.type ?? ""),
    path: String(row?.path ?? ""),
    version: (row?.version as string | null | undefined) ?? null,
    available: row?.available !== false,
  })).filter(shell => shell.id || shell.name || shell.path);
};

export const createTerminal = (request: {
  workspaceId?: string;
  hostWorkspaceTarget?: { rootPath: string; connectionId?: string };
  workingDirectory?: string;
  name?: string;
  shellId?: string;
  shellType?: string;
  cols?: number;
  rows?: number;
}, options?: InvokeCommandOptions) => invokeCommand<TerminalSession>("terminal_create", request, options);

export const writeTerminal = (sessionId: string, data: string, options?: InvokeCommandOptions) =>
  invokeCommand<unknown>("terminal_write", { sessionId, data }, options);

export const resizeTerminal = (sessionId: string, cols: number, rows: number, options?: InvokeCommandOptions) =>
  invokeCommand<unknown>("terminal_resize", { sessionId, cols, rows }, options);

export const closeTerminal = (sessionId: string, options?: InvokeCommandOptions) =>
  invokeCommand<unknown>("terminal_close", { sessionId }, options);

export interface TerminalHistory {
  data: string;
  cursor: number;
  nextOffset: number;
  truncated: boolean;
  cols: number;
  rows: number;
}

/** Replays what a shell already printed, so a reattached view starts in context. */
export const getTerminalHistory = (sessionId: string, afterOffset?: number, route?: InvokeCommandOptions) =>
  invokeRawCommand<TerminalHistory>(
    "terminal_get_history",
    afterOffset !== undefined ? { sessionId, afterOffset } : { sessionId },
    route,
  );

/** A model the host has configured, as the catalog reports it. */
export interface ModelCatalogEntry {
  id: string;
  name: string;
  provider: string;
  model_name: string;
  base_url?: string;
  context_window?: number;
  enabled?: boolean;
  capabilities?: string[];
  /** Embedded reasoning catalog projection from real Rust `RemoteModelConfig`. */
  reasoning?: ReasoningCatalogProjection | null;
  /** What every list shows first (the model); absent from an older host. */
  label?: string;
  /** The secondary text beside `label` (the provider). */
  detail?: string;
}

export interface ModelCatalog {
  version?: number;
  models: ModelCatalogEntry[];
  default_models?: {
    primary?: string | null;
    fast?: string | null;
    [role: string]: string | null | undefined;
  };
  /** Concrete configured model ID resolved from `ai.agent_model_selections.mode`. */
  mode_default_model_id?: string | null;
  session_model_id?: string;
  session_reasoning_preset?: string | null;
}

export const getModelCatalog = (route?: InvokeCommandOptions) =>
  invokeCommand<ModelCatalog>("get_ai_model_catalog", undefined, route);

/**
 * One agent the host can run a session as: a built-in execution profile
 * (`Minimal`, `Standard`, `Ultimate`, `Creative`) or an agent the host configured
 * itself, including external ACP agents.
 */
export interface AgentMode {
  id: string;
  name: string;
  description: string;
  source?: string;
  isReadonly?: boolean;
  toolCount?: number;
  model?: string | null;
}

/**
 * Rebinds a session that has not started yet to another agent. The host also
 * accepts it on a started session, but the desktop refuses that in the UI, so
 * this surface keeps a started session on the agent it ran as.
 */
export const updateSessionMode = (request: {
  sessionId: string;
  modeId: string;
  workspaceId?: string;
  workspacePath?: string;
  includeInternal?: boolean;
}, route?: InvokeCommandOptions) => invokeCommand<unknown>("update_session_mode", request, route);

/** Binds a session to another model; the next turn runs on it. */
export const updateSessionModel = (request: {
  sessionId: string;
  modelName: string;
  /**
   * The reasoning setting the next turn runs at, written together with the model
   * because the host validates the pair. `null` is the model's own default, and
   * leaving it out keeps whatever the session already had.
   */
  reasoningPreset?: string | null;
  /**
   * Explicit session context length limit in tokens (e.g. `300000`).
   * `null` clears the override; omitting leaves the existing value intact.
   */
  contextWindowOverride?: number | null;
  workspaceId?: string;
  workspacePath?: string;
  includeInternal?: boolean;
}, route?: InvokeCommandOptions) => invokeCommand<unknown>("update_session_model", request, route);

/** One reasoning setting a model can run at, as the host's catalog describes it. */
export interface ReasoningPresetDescriptor {
  id: string;
  label: string;
  order: number;
  actions: Array<{ type: string; value?: unknown; enabled?: boolean }>;
  source: string;
  effective_effort?: string;
}

/** The presets a model offers, projected from its provider and its own config. */
export interface ReasoningCatalogProjection {
  status: string;
  default_preset?: string;
  presets: ReasoningPresetDescriptor[];
  manual_only_preset_ids?: string[];
  unavailable_presets?: ReasoningPresetDescriptor[];
}

/**
 * Asks the host what a model can be set to. The request carries the model's own
 * facts (`reasoning` is its `ai.models` entry's block, forwarded unchanged)
 * because the answer depends on the provider the model runs behind.
 */
export const projectAiModelReasoningCatalog = (request: {
  modelId?: string;
  provider: string;
  modelName: string;
  baseUrl: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning: Record<string, unknown>;
}, route?: InvokeCommandOptions) => invokeCommand<ReasoningCatalogProjection>("project_ai_model_reasoning_catalog", request, route);

export interface SessionModelTargetResponse {
  sessionId?: string;
  /** Legacy dev-host shape; real Rust hosts return `selection`. */
  modelId?: string;
  selection?: { kind: string; model_ref?: string; pool_id?: string };
  /** Absent on a host older than this field, which is not the same as `null`. */
  reasoningPreset?: string | null;
  /** Explicit session context length in tokens when overridden. */
  contextWindowOverride?: number | null;
  binding?: { poolId?: string; modelId?: string } | null;
}

/** What a session's next turn is bound to, including its reasoning setting. */
export const getSessionModelTarget = (request: {
  sessionId: string;
  workspaceId?: string;
  workspacePath?: string;
}, route?: InvokeCommandOptions) => invokeCommand<SessionModelTargetResponse>("get_session_model_target", request, route);

/** Updates a session's explicit model/pool target (required when switching out of a model pool). */
export const updateSessionModelTarget = (request: {
  sessionId: string;
  selection: { kind: "model"; model_ref: string } | { kind: "pool"; pool_id: string };
  workspaceId?: string;
  workspacePath?: string;
  includeInternal?: boolean;
}, route?: InvokeCommandOptions) => invokeCommand<SessionModelTargetResponse>("update_session_model_target", request, route);

/** Session lifecycle and row actions; sessions address a workspace by `workspace_id`. */
export interface BlankSessionPreference {
  preferredSessionId?: string;
  excludedSessionIds: string[];
}

export const createSession = (
  request: {
    reuseBlank?: BlankSessionPreference;
    sessionId?: string;
    sessionName: string;
    agentType: string;
    workspacePath?: string;
    workspaceId?: string;
  },
  route?: InvokeCommandOptions,
) =>
  invokeCommand<{
    sessionId: string;
    sessionName: string;
    agentType: string;
    modelId?: string | null;
    modelName?: string | null;
    reused?: boolean;
  }>("create_session", request, route);

export interface FreshExternalSubagentExecution {
  kind: "fresh_external_subagent";
  ecosystemId: string;
  logicalId: string;
}

export interface ExternalCommandSubmission {
  invocation: string;
  execution?: FreshExternalSubagentExecution;
}

export const startDialogTurn = (request: {
  sessionId: string;
  userInput: string;
  originalUserInput?: string;
  userMessageMetadata?: Record<string, unknown>;
  agentType: string;
  workspaceId?: string;
  workspacePath?: string;
  turnId?: string;
  execution?: FreshExternalSubagentExecution;
  imageContexts?: Array<{
    id: string;
    image_path?: string;
    data_url?: string;
    mime_type: string;
    image_name: string;
    file_size: number;
    width?: number;
    height?: number;
    source: string;
  }>;
}, route?: InvokeCommandOptions) => invokeCommand<{ success: boolean; message: string }>("start_dialog_turn", request, route);


/**
 * Injects a message into the turn that is already running instead of waiting for
 * it to finish, which is the desktop surface's default mid-turn policy.
 */
export const steerDialogTurn = (request: {
  sessionId: string;
  dialogTurnId: string;
  content: string;
  displayContent?: string;
  imageContexts?: Array<{
    id: string;
    image_path?: string;
    data_url?: string;
    mime_type: string;
    image_name: string;
    file_size: number;
    width?: number;
    height?: number;
    source: string;
  }>;
}) => invokeCommand<{ success: boolean; steeringId?: string }>("steer_dialog_turn", request);

/** Registers this window as a permission surface; the host then emits `permission://event`. */
export const subscribePermissionRequests = () => invokeCommand<unknown>("subscribe_permission_requests");

export const listPendingPermissionRequests = () => invokeCommand<unknown[]>("list_pending_permission_requests");

export const respondPermission = (request: {
  requestId: string;
  reply: "once" | "always" | "reject";
  feedback?: string;
}) => invokeCommand<unknown>("respond_permission", request);

export const archiveSession = (sessionId: string, workspaceId: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("archive_session", { session_id: sessionId, workspace_id: workspaceId }, route);

export const unarchiveSession = (sessionId: string, workspaceId: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("unarchive_session", { session_id: sessionId, workspace_id: workspaceId }, route);

export const deletePersistedSession = (sessionId: string, workspaceId: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("delete_persisted_session", { session_id: sessionId, workspace_id: workspaceId }, route);

export const forkSession = (
  sourceSessionId: string,
  sourceTurnId: string,
  workspaceId: string,
  route?: InvokeCommandOptions,
  options?: { targetAgentType?: string },
) =>
  invokeCommand<{ sessionId: string; sessionName?: string; agentType?: string }>("fork_session", {
    source_session_id: sourceSessionId,
    source_turn_id: sourceTurnId,
    workspace_id: workspaceId,
    ...(options?.targetAgentType ? { target_agent_type: options.targetAgentType } : {}),
  }, route);

/**
 * The whole `SessionMetadata` a `save_session_metadata` request carries, built
 * from the catalogue row with every field the host stored kept as it was (the
 * desktop sends its full record too). A row this surface only knows from an event
 * may lack required fields; those get neutral values, which the host never
 * writes because it merges only the named `fields`.
 */
export function sessionMetadataForSave(
  row: (SessionSummary & Record<string, unknown>) | null | undefined,
  patch: { sessionId: string; sessionName: string; agentType?: string },
): Record<string, unknown> {
  const now = Date.now();
  const source: Record<string, unknown> = { ...(row ?? {}) };
  // Fields this surface adds while normalizing are not part of the host record.
  delete source.persistedStatus;
  delete source.lastUpdated;
  const num = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const status = source.status === "archived" || source.status === "completed" ? source.status : "active";
  return {
    ...source,
    sessionId: patch.sessionId,
    sessionName: patch.sessionName,
    agentType:
      typeof source.agentType === "string" && source.agentType ? source.agentType : patch.agentType ?? "Standard",
    modelName: typeof source.modelName === "string" ? source.modelName : "",
    createdAt: num(source.createdAt, now),
    lastActiveAt: num(source.lastActiveAt, num(row?.lastUpdated, now)),
    turnCount: num(source.turnCount, 0),
    messageCount: num(source.messageCount, 0),
    toolCallCount: num(source.toolCallCount, 0),
    status,
  };
}

/** `copy_session` answers `SessionLineageCopyResult` in camelCase. */
export interface CopiedSession {
  sessionId?: string;
  sessionName?: string;
  agentType?: string;
}

/** Copies a session with its transcript into a new one, without changing the original. */
export const copySession = (sourceSessionId: string, workspaceId: string, route?: InvokeCommandOptions) =>
  invokeCommand<CopiedSession>("copy_session", {
    source_session_id: sourceSessionId,
    workspace_id: workspaceId,
  }, route);

/**
 * Persists the display name; the host merges the fields it is told changed.
 * `metadata` must deserialize as a whole Rust `SessionMetadata` (agentType,
 * modelName, createdAt, lastActiveAt, turnCount, messageCount, toolCallCount and
 * status are required), even though only `fields` are merged — use
 * `sessionMetadataForSave` to build it from the catalogue row.
 */
export const saveSessionName = (metadata: Record<string, unknown>, workspaceId: string, route?: InvokeCommandOptions) =>
  invokeCommand<unknown>("save_session_metadata", {
    metadata,
    fields: ["sessionName"],
    workspace_id: workspaceId,
  }, route);

export type SessionRollbackOutcome =
  | {
      status?: "completed";
      composer?: { kind: "replace"; text: string } | { kind: "preserve" | "clear" };
    }
  | { status: "recovery_required"; reason: string };

/**
 * Drops `targetTurnId` and all later turns and restores the files they changed.
 * The host checks that the session is idle and the storage index still matches.
 */
export const rollbackSessionToTurn = (request: {
  sessionId: string;
  targetTurnId: string;
  workspaceId: string;
  workspacePath?: string;
  expectedStorageTurnIndex: number;
}, options?: InvokeCommandOptions) =>
  invokeCommand<SessionRollbackOutcome>(
    "rollback_session_to_turn",
    {
      sessionId: request.sessionId,
      targetTurnId: request.targetTurnId,
      workspaceId: request.workspaceId,
      workspacePath: request.workspacePath ?? "",
      requireIdle: true,
      expectedStorageTurnIndex: request.expectedStorageTurnIndex,
    },
    options,
  );

/**
 * Resumes a turn the runtime interrupted (`DialogTurnData.recovery.status ==
 * "interrupted"`). `executionGeneration` is the one the persisted record names,
 * so a resume another surface already started is refused instead of doubled.
 */
export const recoverInterruptedDialogTurn = (request: {
  sessionId: string;
  dialogTurnId: string;
  executionGeneration: number;
  workspaceId?: string;
  workspacePath?: string;
}, options?: InvokeCommandOptions) => invokeCommand<unknown>("recover_interrupted_dialog_turn", request, options);

// Turn and session policy (wave 3 session). The host decides what a message
// written during a turn does, which modes a session may switch to, which slash
// commands exist, how a turn stops and which sessions are unread.

export interface SubmitUserMessageResult {
  outcome: "started" | "steered" | "queued" | "failed";
  turnId: string;
  forkedSessionId?: string;
  error?: string;
  /** On a steered receipt this is the successor turn. Older inline-only hosts omit it. */
  queueItemId?: string;
  steeringId?: string;
}

export const submitUserMessage = (request: {
  sessionId: string;
  workspaceId?: string;
  text: string;
  displayText?: string;
  userMessageMetadata?: Record<string, unknown>;
  agentType?: string;
  attachments?: Array<Record<string, unknown>>;
  turnId?: string;
  continueFromTurnId?: string;
  /** An explicit choice for this message; omitted, the host's stored policy applies. */
  sendDuringTurn?: "immediate" | "queue";
}, route?: InvokeCommandOptions) => invokeCommand<SubmitUserMessageResult>("submit_user_message", request, route);

export interface SessionModeCatalogEntry {
  id: string;
  label: string;
  description: string;
  profile: boolean;
  switchable: boolean;
  runtimeKind?: "native" | "acp" | (string & {});
  clientId?: string;
  availability?: "ready" | "needs_setup" | "unavailable" | (string & {});
  statusHint?: string;
}

export interface SessionModeCatalog {
  entries: SessionModeCatalogEntry[];
  defaultModeId: string;
  sessionModeId?: string;
  sessionStarted?: boolean;
}

export interface AcpAvailableCommand {
  name: string;
  description: string;
  inputHint?: string;
}

export interface AcpPlanEntry {
  content: string;
  priority: string;
  status: string;
}

export interface AcpSessionModelOption {
  id: string;
  name: string;
  providerName?: string;
  description?: string;
}

export interface AcpSessionConfigSelectOption {
  value: string;
  name: string;
  description?: string;
}

export type AcpSessionConfigOption =
  | {
      id: string;
      name: string;
      description?: string;
      category?: string;
      type: "select";
      currentValue: string;
      options: AcpSessionConfigSelectOption[];
    }
  | {
      id: string;
      name: string;
      description?: string;
      category?: string;
      type: "boolean";
      currentValue: boolean;
    };

export interface AcpHandoffExcerpt {
  turnId: string;
  clientId: string;
  question: string;
  answer: string;
}

export interface AcpSessionOptions {
  supportsAgentHandoff?: boolean;
  handoffExcerpts?: AcpHandoffExcerpt[];
  handoffRevision?: string;
  agentDisconnected?: boolean;
  needsInitialOptions?: boolean;
  availableCommands?: AcpAvailableCommand[];
  currentModelId?: string | null;
  availableModels: AcpSessionModelOption[];
  modelConfigId?: string | null;
  configOptions: AcpSessionConfigOption[];
}

export const getAcpSessionOptions = (request: {
  sessionId: string;
  clientId: string;
  handoffFromClientId?: string;
  observeOnly?: boolean;
  workspaceId?: string;
  workspacePath?: string;
}, route?: InvokeCommandOptions) =>
  invokeCommand<AcpSessionOptions>("get_acp_session_options", request, route);

export const getAcpSessionCommands = (request: {
  sessionId: string;
  clientId: string;
  observeOnly?: boolean;
  workspaceId?: string;
  workspacePath?: string;
}, route?: InvokeCommandOptions) =>
  invokeCommand<AcpAvailableCommand[]>("get_acp_session_commands", request, route);

export const setAcpSessionModel = (request: {
  sessionId: string;
  clientId: string;
  modelId: string;
  workspaceId?: string;
  workspacePath?: string;
}, route?: InvokeCommandOptions) =>
  invokeCommand<AcpSessionOptions>("set_acp_session_model", request, route);

export const setAcpSessionConfigOption = (request: {
  sessionId: string;
  clientId: string;
  configId: string;
  value: { type: "select"; value: string } | { type: "boolean"; value: boolean };
  workspaceId?: string;
  workspacePath?: string;
}, route?: InvokeCommandOptions) =>
  invokeCommand<AcpSessionOptions>("set_acp_session_config_option", request, route);

export const getSessionModeCatalog = (request: {
  workspaceId?: string;
  workspacePath?: string;
  sessionId?: string;
}, route?: InvokeCommandOptions) => invokeCommand<SessionModeCatalog>("get_session_mode_catalog", request, route);

export interface SessionCommandDescriptor {
  id: string;
  command: string;
  labelKey: string;
  description: string;
  idleOnly: boolean;
  available: boolean;
  args?: string[];
  argHint?: string;
}

export const listSessionCommands = (sessionId: string | null, route?: InvokeCommandOptions) =>
  invokeCommand<SessionCommandDescriptor[]>("list_session_commands", sessionId ? { sessionId } : {}, route);

export const executeSessionCommand = (request: {
  sessionId: string;
  id: string;
  arg?: string;
  workspaceId?: string;
}, route?: InvokeCommandOptions) => invokeCommand<{ id: string; outcome: string; turnId?: string; prune?: { recentTurns: number; earlierUserMessages: number; imagesReplaced: number; exceedsWindow: boolean } }>("execute_session_command", request, route);

export const stopDialogTurn = (sessionId: string, dialogTurnId?: string, route?: InvokeCommandOptions) =>
  invokeCommand<{ turnId: string; method: string }>("stop_dialog_turn", {
    sessionId,
    ...(dialogTurnId ? { dialogTurnId } : {}),
  }, route);

export const markSessionSeenOnHost = (
  request: {
    sessionId: string;
    workspaceId?: string;
    seenThroughMs?: number;
  },
  options?: { target?: string },
) => invokeCommand<{ changed: boolean }>("mark_session_seen", request, options);

export type SnapshotPeriod = "thirtyDays" | "sevenDays" | "all";

interface SnapshotCandidate {
  sessionId: string;
  name: string;
  activeAt: number;
  revision: string;
  removed?: boolean;
}

export interface SnapshotStorageOverview {
  totalBytes: number;
  unidentifiedBytes: number;
  scanErrors: string[];
  workspaces: {
    workspaceId: string;
    name: string;
    location: string;
    bytes: number;
    sharedBytes: number;
    estimatedBytes: number;
    skippedSessions: number;
    candidates: SnapshotCandidate[];
    warning: string | null;
    unverifiedReferences: boolean;
  }[];
}

interface SnapshotCleanupResult {
  removedSessions: number;
  skippedSessions: number;
  freedBytes: number;
  errors: string[];
}

export function inspectSnapshotStorage(period: SnapshotPeriod, route?: InvokeCommandOptions) {
  return invokeCommand<SnapshotStorageOverview>("inspect_snapshot_storage", { period }, route);
}

export function cleanSnapshotStorage(
  workspaceId: string,
  period: SnapshotPeriod,
  candidates: SnapshotCandidate[],
  route?: InvokeCommandOptions,
) {
  return invokeCommand<SnapshotCleanupResult>("clean_snapshot_storage", { workspaceId, period, candidates }, route);
}
