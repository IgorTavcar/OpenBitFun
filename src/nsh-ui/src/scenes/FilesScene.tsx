import { WorkspaceIndexStatus } from "../ui/WorkspaceIndexStatus";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { ActionItem } from "../../../../design-system/packages/nsh-ui/src/actions";
import { DataGrid } from "../../../../design-system/packages/nsh-ui/src/dataTable";
import { PopupOverlay, PopupPresence } from "../ui/popupPresence";
import { FileMediaPlayer } from "../ui/FileMediaPlayer";
import { FileBreadcrumbs } from "../ui/FileBreadcrumbs";
import { ToolPaneHeader } from "../ui/toolPane";
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  keymap,
  List,
  openUrl,
  platform,
  untracked,
  Scroll,
  signal,
  Text,
  View,
  WebView,
  type InputRef,
  type Signal,
  type Point,
  type ViewRef,
} from "nsh";
import {
  DiffView,
  type DiffStats,
  Editor,
  Tree,
  type EditorRef,
  type EditorSearchResult,
  type EditorSelection,
  type TreeEntry,
  type TreeItem,
  type TreeRef,
} from "nsh/base";
import { basename, extensionOf, formatBytes, formatCount, formatPlural } from "../format";
import { localizeHostError, tr } from "../i18n";
import { codeSnippetLabel, codeSnippetPromptToken, createCodeSnippetContext } from "../codeSnippetReference";
import { isDesktopLocalShell, isRemotePeerContext } from "../shared/deviceScope";
import {
  basenameOfPath,
  dirnameOfPath,
  isRemoteWorkspace as isRemoteWorkspaceRecord,
  resolveWorkspaceMarkdownLink,
} from "../shared/workspaceUtils";
import { canUseLocalFileActions, openFileExternally, revealFileInManager } from "../fileOpenAction";
import {
  activeFileEditorOptions,
  activeFileEditorConfig,
  beginEditFile,
  cancelCloseTab,
  cancelDelete,
  cancelEdit,
  cancelEditFile,
  cancelEncodingSave,
  cancelSaveConflict,
  canReopenWithEncoding,
  changedOnDisk,
  changedPaths,
  closeOtherTabs,
  closeTab,
  commitEdit,
  confirmingCloseTab,
  confirmingDelete,
  confirmingEncodingSave,
  dirChildren,
  dirnameOf,
  editingContent,
  expandedDirs,
  fileSaving,
  fileWatchState,
  gitChanges,
  gitListOpen,
  gitStatus,
  hasUnsavedEdit,
  holdFilesStatusWatch,
  ensureWorkspaceWatch,
  isDirtyPath,
  isTableFile,
  readTablePreview,
  type TablePreview,
  previewKindOf,
  joinPath,
  keepDraftOverDisk,
  loadRoot,
  openDiffReview,
  openFile,
  openFileAt,
  openFilePaths,
  type OpenFile,
  pasteFromClipboard,
  canImportNativeFiles,
  canPasteFiles,
  copyWorkspacePath,
  importDroppedFiles,
  uploadFilesFromPicker,
  fileImportDirectory,
  pdfPreviewSupported,
  pendingEdit,
  refreshDirectory,
  refreshFileEditorConfig,
  reloadFromDisk,
  reopenWithEncoding,
  removeSelected,
  requestCloseTab,
  requestDelete,
  retryFileWatch,
  revealPath,
  cancelFileDownload,
  downloadWorkspaceFile,
  fileDownloadMode,
  fileTransfers,
  runFileSearch,
  saveAndCloseTab,
  clearFileSearchResults,
  scheduleFileSearch,
  setFileSearchQuery,
  searchCaseSensitive,
  searchRegex,
  searchRunning,
  searchTruncated,
  searchWholeWord,
  type SearchHit,
  saveConflict,
  saveEditedFile,
  saveOpenPdfReviews,
  searchMode,
  searchFoundNothing,
  searchQuery,
  searchResults,
  selectedPath,
  setActiveFileEditorOptions,
  type FileEditorOptions,
  setEditingContent,
  setExpanded,
  startCreate,
  startRename,
} from "../fileStore";
import { editorFileEncodings, type EditorFileEncoding } from "../editorFileEncoding";
import { fleetDeviceById } from "../fleetStore";
import {
  auxUsingSecondary,
  toolDeviceId as deviceContext,
  toolWorkspace as activeWorkspace,
  toolWorkspaceId as activeWorkspaceId,
  toolWorkspaceRoot as activeWorkspaceRoot,
} from "../auxScope";
import {
  activeScene,
  activeSession,
  activeSessionDevice,
  auxFileRequest,
  composerText,
  navigateScene,
  openInAuxPane,
  secondarySessionDevice,
  secondarySessionId,
  secondaryWorkspaceId,
} from "../state";
import { attachFileToDraft, attachWorkspaceFileReference } from "../attachmentStore";
import { primaryComposerDraft, secondaryComposerDraft } from "../composerDraftStore";
import { secondaryComposerText, secondaryWorkspaceRoot } from "../splitSessionStore";
import { settingsValues } from "../settingsStore";
import { entryDeviceId, fleetActive, invokeCommand, windowShellId } from "../bridge";
import { openTerminal } from "../terminalStore";
import type { MarkdownImageWorkspace } from "../ui/markdownDocumentImage";
import {
  compactLayout,
  componentAppearance,
  componentWorkbenchAppearance,
  elevationShadow,
  fontMono,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textStyle,
  touchSlop,
  uiFontWeight,
} from "../theme";
import { deviceException, stateColor } from "../ui/fleet";
import { Icon, type IconName } from "../ui/icons";
import {
  createDiffViewStyles,
  createEditorStyles,
  inferCodeLanguage,
} from "../ui/markdown";
import {
  askAiInDocument,
  copyDocumentMarkdown,
  documentWebViewsAvailable,
  hasRichPreviewBlocks,
  MarkdownDocumentEditor,
  MarkdownPreview,
  type MarkdownDocumentMode,
  visualEditBlock,
  visualEditBlockMessage,
  VisualEditNotice,
} from "../ui/markdownEditor";
import {
  MOTION_DURATION,
  paintTransition,
  pressTransition,
  rotatingChevronStyle,
  Spinner,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "../ui/motion";
import { createImageViewState, ImageViewerSurface } from "../ui/ImageLightbox";
import { PdfReviewWorkspace } from "../ui/PdfReviewWorkspace";
import { LatexDocumentLayout } from "../ui/LatexDocumentLayout";
import { LatexSourceTools } from "../ui/LatexSourceTools";
import { rendererAssets } from "../documentRenderers";
import { defaultEditorIndentation, editorLanguages, resolveEditorLanguage } from "../ui/editorLanguages";
import { guessEditorIndentation } from "../ui/editorIndentation";
import { FloatingNotice, ContextMenuOverlay, DropdownMenu, menuSurfaceStyle, popoverWidth, pushToast, registerEscapeDismiss, type DropdownMenuItem } from "../ui/overlays";
import { bindShortcutById, codeEditorFocused, markdownVisualFocused, shortcutLabelFor } from "../shortcutsStore";
import { onMiddleClick } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { TabGroup } from "../ui/TabGroup";
import { buildOpenPlan, currentPlanBuild, planBuildBlocked } from "../planBuildActions";
import { isPlanDocument, readPlanDocument } from "../planDocument";
import { PlanDocument } from "../ui/PlanDocument";
import {
  Button,
  EmptyStateCard,
  focusRingStyle,
  IconButton,
  InlineConfirmBar,
  InputBox,
  SegmentedTabs,
  SplitHandle,
  splitDragging,
  TooltipBubble,
} from "../ui/primitives";
import { ProgressBar } from "../ui/ProgressBar";
import { RemoteWorkspaceStatusBanner } from "../ui/RemoteWorkspaceStatusBanner";
import {
  createSceneWidth,
  DocumentTabSurface,
  documentTabStyle,
  toolBarStyle,
  StackBackButton,
  WORKBENCH_TOUCH_MIN,
} from "../ui/workbenchLayout";
import { createContextMenuTrigger, touchAwareHoverStyle } from "../ui/touchInteraction";

/** A directory that has not been read yet needs one row so that it can expand. */
const PLACEHOLDER_SUFFIX = "/\u0000loading";

const EXPLORER_MIN_WIDTH = 204;
const EXPLORER_MAX_WIDTH = 440;
const MAX_GUIDE_DEPTH = 6;
/** The desktop explorer's indent per level. */
const INDENT_STEP = 16;

const editValue = signal("");
const explorerOpen = signal(true);
const explorerWidth = signal(260);
const fileDiffLayout = signal<"unified" | "split">("unified");

// ── Documents (Markdown editable Preview | Split | Source, HTML & PDF previews) ──

type MarkdownTab = "preview" | "split" | "source";
type MarkdownMode = "visual" | "preview" | "split" | "source";

const MARKDOWN_SPLIT_MIN_WIDTH = 680;

/** Per-file Markdown view tab (`"preview"` by default: directly editable visual preview when supported). */
const markdownTabByPath = signal<Record<string, MarkdownTab>>({});
/** Per-file override to edit visually even when a file contains Mermaid/KaTeX rich blocks. */
const markdownForceVisualPaths = signal<Record<string, true>>({});
/** Bumped when returning to Preview from Source/Split so fidelity & rich-block checks see the latest draft. */
const markdownCheckVersion = signal(0);
/** Split-mode ratio (0.28..0.72) between the left source editor and right live preview. */
const markdownSplitRatio = signal(0.5);
/** Measured width of the preview pane (defaults wide so desktop tests see Split before first layout). */
const previewPaneWidth = signal(900);
/** HTML files showing their rendered preview instead of the source. */
const htmlPreviewPaths = signal<Record<string, true>>({});

const openPlan = computed(() => {
  const file = openFile();
  return file?.kind === "markdown" && !file.large && isPlanDocument(file.path)
    ? readPlanDocument(editingContent() ?? file.content)
    : null;
});

function fileVisualBlock(path: string, text: string) {
  const plan = isPlanDocument(path) ? readPlanDocument(text) : null;
  return plan?.kind === "invalid" ? "fidelity" : visualEditBlock(plan?.body ?? text);
}

function canSplitMarkdown(narrow: boolean): boolean {
  return !narrow && previewPaneWidth() >= MARKDOWN_SPLIT_MIN_WIDTH;
}

/** Why the open Markdown file cannot edit visually (raw HTML, reference links, footnotes, alerts, or no kernel). */
const markdownBlock = computed(() => {
  markdownCheckVersion();
  const file = openFile();
  if (!file || file.kind !== "markdown" || file.large) return null;
  return fileVisualBlock(file.path, untracked(() => editingContent()) ?? file.content);
});

function markdownSourceKey(path: string): string {
  return JSON.stringify([deviceContext(), activeWorkspaceId(), path]);
}
/** Whether the open Markdown file contains Mermaid diagrams or display math (`$$...$$`) islands. */
const markdownRichBlocks = computed(() => {
  markdownCheckVersion();
  const file = openFile();
  if (!file || file.kind !== "markdown" || file.large) return false;
  return hasRichPreviewBlocks(untracked(() => editingContent()) ?? file.content);
});

const markdownTab = computed<MarkdownTab>(() => {
  const file = openFile();
  if (!file || file.kind !== "markdown") return "preview";
  return markdownTabByPath()[markdownSourceKey(file.path)] ?? "preview";
});

/**
 * What the Markdown body shows:
 * - `"visual"`: editable WYSIWYG preview (`MarkdownDocumentEditor`, default for standard & frontmatter docs)
 * - `"preview"`: read-only rich preview (`MarkdownPreview`, for Mermaid/KaTeX, raw HTML, lossy syntax, or large files)
 * - `"split"`: side-by-side live Source editor + rendered `MarkdownPreview`
 * - `"source"`: full-pane syntax-highlighted Markdown `Editor`
 */
const markdownMode = computed<MarkdownMode | null>(() => {
  const file = openFile();
  if (!file || file.kind !== "markdown") return null;
  const tab = markdownTab();
  if (tab === "source") return "source";
  if (tab === "split") return previewPaneWidth() >= MARKDOWN_SPLIT_MIN_WIDTH ? "split" : "source";
  if (file.large || editingContent() === null) return "preview";
  if (markdownBlock() !== null || (openPlan()?.kind === "plan" && !markdownForceVisualPaths()[markdownSourceKey(file.path)])) return "preview";
  if (markdownRichBlocks() && !markdownForceVisualPaths()[markdownSourceKey(file.path)]) return "preview";
  return "visual";
});

function setMarkdownForceVisual(path: string, force: boolean): void {
  const key = markdownSourceKey(path);
  markdownForceVisualPaths.update(current => {
    const next = { ...current };
    if (force) next[key] = true;
    else delete next[key];
    return next;
  });
}

function setMarkdownTab(path: string, tab: MarkdownTab): void {
  const key = markdownSourceKey(path);
  if (tab === "preview") setMarkdownForceVisual(path, false);
  markdownCheckVersion.update(v => v + 1);
  markdownTabByPath.update(current => {
    if (tab === "preview") {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    }
    return { ...current, [key]: tab };
  });
}

function enterMarkdownSource(path: string): void {
  if (editingContent() === null) beginEditFile();
  setMarkdownTab(path, "source");
}

function enterMarkdownSplit(path: string): void {
  if (editingContent() === null) beginEditFile();
  setMarkdownTab(path, "split");
}

function enterMarkdownVisual(path: string): void {
  const file = openFile();
  if (!file || file.path !== path) return;
  const block = fileVisualBlock(path, editingContent() ?? file.content);
  if (block) {
    pushToast(visualEditBlockMessage(block));
    return;
  }
  if (editingContent() === null) beginEditFile();
  const key = markdownSourceKey(path);
  setMarkdownForceVisual(path, true);
  markdownCheckVersion.update(v => v + 1);
  markdownTabByPath.update(current => {
    if (!(key in current)) return current;
    const next = { ...current };
    delete next[key];
    return next;
  });
}
function selectMarkdownMode(mode: MarkdownDocumentMode): void {
  const file = openFile();
  if (file?.kind !== "markdown") return;
  if (mode === "source") enterMarkdownSource(file.path);
  else if (mode === "visual") {
    if (markdownBlock() || file.large) enterMarkdownSource(file.path);
    else enterMarkdownVisual(file.path);
  } else setMarkdownTab(file.path, "preview");
}


function isHtmlFile(path: string): boolean {
  const ext = extensionOf(path);
  return ext === "html" || ext === "htm";
}

const htmlPreviewing = computed(() => {
  const file = openFile();
  return Boolean(file && file.kind === "code" && isHtmlFile(file.path) && htmlPreviewPaths()[file.path]);
});

const tablePreviewing = computed(() => {
  const file = openFile();
  return Boolean(file && (file.kind === "text" || file.kind === "binary") && isTableFile(file.path) && activeFileEditorOptions()?.tablePreview);
});

const hasSourceEditor = computed(() => {
  const file = openFile();
  if (!file || tablePreviewing()) return false;
  if (file.kind === "code") return !htmlPreviewing();
  if (file.kind === "text") return editingContent() !== null;
  if (file.kind === "markdown") {
    const mode = markdownMode();
    return mode === "source" || mode === "split";
  }
  return false;
});

function setHtmlPreview(path: string, preview: boolean): void {
  htmlPreviewPaths.update(current => {
    const next = { ...current };
    if (preview) next[path] = true;
    else delete next[path];
    return next;
  });
}

/**
 * Full HTML preview: the desktop's HTML gateway (`html_preview_create`) serves
 * the page and its CSS, scripts and images from the workspace (local, SSH or a
 * peer device's) on a loopback origin, so the page runs as it would in a
 * browser. A browser tab, the phone or a hosted page has no gateway of its own
 * and shows the page's markup alone, with scripts off.
 */
function htmlGatewayAvailable(): boolean {
  // The native desktop runs the controller backend that owns the gateway.
  return windowShellId() === "nsh-desktop" && isDesktopLocalShell();
}

interface HtmlGatewaySession {
  key: string;
  url: string;
  sessionId: string;
}

const htmlGateway = signal<HtmlGatewaySession | null>(null);
const htmlGatewayError = signal<string | null>(null);
let htmlGatewayTicket = 0;
let htmlWebView: { reload(): void } | null = null;

function releaseHtmlGatewaySession(sessionId: string): void {
  void invokeCommand<unknown>("html_preview_release", { sessionId }).catch(() => undefined);
}

function closeHtmlGateway(): void {
  htmlGatewayTicket += 1;
  const current = untracked(htmlGateway);
  if (current) releaseHtmlGatewaySession(current.sessionId);
  htmlGateway.set(null);
  htmlGatewayError.set(null);
}

async function openHtmlGateway(path: string): Promise<void> {
  const workspaceId = activeWorkspaceId();
  const device = deviceContext();
  const peer = isRemotePeerContext(device);
  const key = `${device}|${workspaceId}|${path}`;
  if (untracked(htmlGateway)?.key === key) return;
  closeHtmlGateway();
  const ticket = htmlGatewayTicket;
  try {
    const reply = await invokeCommand<{ url?: string; sessionId?: string } | null>("html_preview_create", {
      filePath: path,
      ...(workspaceId ? { workspaceId } : {}),
      ...(peer && device ? { peerDeviceMode: true, peerDeviceId: device } : {}),
    });
    if (!reply?.url || !reply.sessionId) throw new Error("HTML preview did not return a page");
    if (ticket !== htmlGatewayTicket) {
      releaseHtmlGatewaySession(reply.sessionId);
      return;
    }
    htmlGateway.set({ key, url: reply.url, sessionId: reply.sessionId });
  } catch (error) {
    if (ticket === htmlGatewayTicket) htmlGatewayError.set(error instanceof Error ? error.message : String(error));
  }
}

/**
 * "Open in browser": on local workspaces of this desktop it opens the local
 * file directly; on peer or SSH remote workspaces on desktop it opens the
 * controller's loopback HTML preview gateway URL in the user's browser.
 */
function canOpenInSystemBrowser(): boolean {
  if (windowShellId() !== "nsh-desktop") return false;
  if (!isRemoteWorkspace() && (!fleetActive() || !deviceContext() || deviceContext() === entryDeviceId())) {
    return true;
  }
  return htmlGatewayAvailable();
}

async function openHtmlInSystemBrowser(path: string): Promise<void> {
  try {
    const isLocalOwnFile =
      !isRemoteWorkspace() && (!fleetActive() || !deviceContext() || deviceContext() === entryDeviceId());
    if (isLocalOwnFile) {
      await invokeCommand<unknown>("open_html_file_in_browser", { path });
      return;
    }
    await openHtmlGateway(path);
    const url = untracked(htmlGateway)?.url;
    if (!url) throw new Error(untracked(htmlGatewayError) || tr("error.unsupported"));
    await openUrl(url);
  } catch (error) {
    pushToast(localizeHostError(error instanceof Error ? error.message : String(error)), "error");
  }
}

function docMenuItems(narrow: boolean): DropdownMenuItem[] {
  const file = openFile();
  if (!file || file.kind !== "markdown") return [];
  const mode = markdownMode();
  const items: DropdownMenuItem[] = [];
  if (mode === "visual") {
    items.push({
      id: "doc-ask-ai",
      label: tr("doc.askAi"),
      icon: "sparkles",
      accessibilityLabel: "doc-ask-ai",
      onSelect: () => askAiInDocument(editorSelectionKey(file.path)),
    });
    if (canSplitMarkdown(narrow)) {
      items.push({
        id: "doc-split-view",
        label: tr("doc.split"),
        icon: "panel-right",
        accessibilityLabel: "doc-split-view",
        onSelect: () => enterMarkdownSplit(file.path),
      });
    }
    items.push({
      id: "doc-edit-source",
      label: tr("doc.editAsSource"),
      icon: "code",
      accessibilityLabel: "doc-edit-source",
      onSelect: () => enterMarkdownSource(file.path),
    });
  } else if (mode === "preview") {
    if (!file.large && canSplitMarkdown(narrow)) {
      items.push({
        id: "doc-split-view",
        label: tr("doc.splitToEdit"),
        icon: "panel-right",
        accessibilityLabel: "doc-split-view",
        onSelect: () => enterMarkdownSplit(file.path),
      });
    }
    items.push({
      id: "doc-edit-source",
      label: tr("doc.editAsSource"),
      icon: "code",
      accessibilityLabel: "doc-edit-source",
      onSelect: () => enterMarkdownSource(file.path),
    });
    if (!file.large && !markdownBlock() && markdownRichBlocks()) {
      items.push({
        id: "doc-edit-visual",
        label: tr("doc.editVisually"),
        icon: "file-text",
        accessibilityLabel: "doc-edit-visual",
        onSelect: () => enterMarkdownVisual(file.path),
      });
    }
  } else if ((mode === "source" || mode === "split") && !file.large && !markdownBlock()) {
    items.push({
      id: "doc-edit-visual",
      label: tr("doc.editVisually"),
      icon: "file-text",
      accessibilityLabel: "doc-edit-visual",
      onSelect: () => enterMarkdownVisual(file.path),
    });
  }
  return items;
}

/** A PDF in the desktop's web view: its own viewer draws it, from the bytes the host read. */
function pdfDocumentHtml(base64: string, background: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:${background}}` +
    `embed{width:100%;height:100%;border:0}</style></head><body>` +
    `<embed src="data:application/pdf;base64,${base64}" type="application/pdf"></body></html>`
  );
}

function fileIconForPath(path: string, isDir: boolean, isExpanded: boolean): IconName {
  if (isDir) return isExpanded ? "folder-open" : "folder";
  switch (previewKindOf(path)) {
    case "image": return "image";
    case "audio": return "waveform";
    case "video": return "play";
    case "archive": return "package";
    case "code": return "file-code";
    case "document": case "pdf": case "markdown": return "file-text";
    default: return isTableFile(path) || ["txt", "log", "rst"].includes(extensionOf(path)) ? "file-text" : "file";
  }
}

function fileIconColor(_path: string, isDir: boolean, selected: boolean): string {
  if (selected) return palette().text;
  return isDir ? palette().textSecondary : palette().textMuted;
}

const changedAncestors = computed(() => {
  const ancestors = new Set<string>();
  for (const path of changedPaths()) {
    let dir = dirnameOf(path);
    while (dir && !ancestors.has(dir)) {
      ancestors.add(dir);
      const parent = dirnameOf(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return ancestors;
});

function hasChangedDescendant(dirPath: string): boolean {
  const normalized = dirPath.replace(/[\\/]+$/, "");
  return changedAncestors().has(dirPath) || changedAncestors().has(normalized);
}

const treeItems = computed<TreeItem[]>(() => {
  const children = dirChildren();
  const build = (directory: string): TreeItem[] =>
    (children[directory] ?? []).map(entry => {
      const item: TreeItem = { id: entry.path, label: basename(entry.path) || entry.path };
      if (entry.isDirectory) {
        const loaded = children[entry.path];
        item.expandable = true;
        item.children = loaded
          ? build(entry.path)
          : [{ id: `${entry.path}${PLACEHOLDER_SUFFIX}`, label: tr("common.loading"), disabled: true }];
      }
      return item;
    });
  return build(activeWorkspaceRoot());
});

/** The expanded directories as a set: tree rows ask once each, per render. */
const expandedDirSet = computed(() => new Set(expandedDirs()));

/** Every directory the tree knows about, so selecting one never reads it as a file. */
const knownDirectoryPaths = computed(() => {
  const directories = new Set<string>();
  const visit = (entries: ReadonlyArray<{ path: string; isDirectory: boolean }>) => {
    for (const entry of entries) {
      if (entry.isDirectory) directories.add(entry.path);
    }
  };
  for (const entries of Object.values(dirChildren())) visit(entries);
  return directories;
});

async function copyText(text: string): Promise<void> {
  try {
    await Clipboard.writeText(text);
    pushToast(tr("files.copied"), "success");
  } catch (error) {
    pushToast(localizeHostError(error), "error");
  }
}

function isEditableKind(kind: string): boolean {
  return kind === "code" || kind === "markdown" || kind === "text";
}

function isDirectoryPath(path: string): boolean {
  return path === activeWorkspaceRoot() || knownDirectoryPaths().has(path);
}

function isRemoteWorkspace(): boolean {
  return isRemoteWorkspaceRecord(activeWorkspace());
}

function revealInExplorerDisabled(): boolean {
  return !canUseLocalFileActions({ deviceId: deviceContext(), isRemoteWorkspace: isRemoteWorkspace() });
}

function revealInExplorerDisabledLabel(): string {
  return isRemoteWorkspace() ? tr("files.revealLocalOnly") : tr("files.revealDesktopOnly");
}

function openExternalDisabledLabel(): string {
  return isRemoteWorkspace() ? tr("files.openExternalLocalOnly") : tr("files.openExternalDesktopOnly");
}

function localFileTarget(path: string) {
  return { path, workspaceId: activeWorkspaceId(), deviceId: deviceContext(), isRemoteWorkspace: isRemoteWorkspace() };
}

function openInDefaultApp(path: string) {
  return openFileExternally(localFileTarget(path));
}

function revealInSystemExplorer(path: string) {
  return revealFileInManager(localFileTarget(path));
}

/** A path the explorer should scroll to once its row is loaded and shown. */
const treeLocateRequest = signal<string | null>(null);

/** Opens the explorer, expands the file's folders, selects it and scrolls its row into view. */
async function locateInFileTree(path: string): Promise<void> {
  explorerOpen.set(true);
  treeLocateRequest.set(null);
  const target = await revealPath(path);
  if (target) treeLocateRequest.set(target);
}

function addPathToChat(path: string, directory: boolean): void {
  const name = basename(path) || path;
  const targetIsSplit = auxUsingSecondary() && Boolean(secondarySessionId());
  const draft = (targetIsSplit ? secondaryComposerDraft : primaryComposerDraft).capture();
  const root = targetIsSplit ? (secondaryWorkspaceRoot() || activeWorkspaceRoot()) : activeWorkspaceRoot();
  attachWorkspaceFileReference(
    {
      workspaceRoot: root,
      idPrefix: targetIsSplit ? "sec-" : "",
      onAddFile: item => attachFileToDraft(draft, item),
    },
    { path, name, isDirectory: directory },
  );
  pushToast(tr("files.addedToChat", { name }), "success");
}

function openTerminalAt(path: string): void {
  const directory = isDirectoryPath(path) ? path : dirnameOf(path) || activeWorkspaceRoot();
  void openTerminal(activeWorkspaceId(), { workingDirectory: directory });
  if (activeScene() === "sessions") openInAuxPane("terminal");
  else navigateScene("terminal");
}

/**
 * The explorer's menu, for one path (the row under the cursor) or the root.
 * Items the workspace cannot honour (revealing a remote file in this machine's
 * file manager) stay visible and disabled, with the reason in their label.
 */
function fileMenuItems(target: string | null = selectedPath()): DropdownMenuItem[] {
  const hasSelection = Boolean(target);
  const selected = target ?? "";
  const directory = hasSelection ? isDirectoryPath(selected) : true;
  const createIn = (mode: "file" | "directory") => {
    if (target) selectedPath.set(target);
    else selectedPath.set(null);
    startCreate(mode);
  };
  const items: DropdownMenuItem[] = [];
  if (hasSelection && !directory) {
    items.push(
      {
        id: "open",
        label: tr("files.open"),
        icon: "file-code",
        onSelect: () => void openFileAt(selected),
      },
      {
        id: "open-external",
        label: revealInExplorerDisabled() ? openExternalDisabledLabel() : tr("files.openInDefaultApp"),
        icon: "external-link",
        disabled: revealInExplorerDisabled(),
        onSelect: () => void openInDefaultApp(selected),
      },
    );
  }
  items.push(
    {
      id: "new-file",
      label: tr("files.newFile"),
      icon: "plus",
      accessibilityLabel: "New file",
      onSelect: () => createIn("file"),
    },
    {
      id: "new-folder",
      label: tr("files.newFolder"),
      icon: "folder-plus",
      accessibilityLabel: "New folder",
      onSelect: () => createIn("directory"),
    },
    {
      id: "upload-files",
      label: tr("files.uploadFiles"),
      icon: "upload",
      accessibilityLabel: "Upload files",
      onSelect: () => void uploadFilesFromPicker(target),
    },
    ...(hasSelection
      ? [{
          id: "copy-entry",
          label: tr("common.copy"),
          icon: "copy" as IconName,
          accessibilityLabel: "Copy",
          onSelect: () => copyWorkspacePath(selected),
        }]
      : []),
    ...(canPasteFiles()
      ? [{
          id: "paste",
          label: tr("common.paste"),
          icon: "clipboard-paste" as IconName,
          accessibilityLabel: "Paste",
          onSelect: () => void pasteFromClipboard(target),
        }]
      : []),
    { id: "sep-1", label: "", separator: true },
  );
  if (hasSelection) {
    items.push(
      {
        id: "add-to-chat",
        label: tr("files.addToChat"),
        icon: "at",
        onSelect: () => addPathToChat(selected, directory),
      },
      {
        id: "copy-path",
        label: tr("files.copyPath"),
        icon: "copy",
        onSelect: () => void copyText(selected),
      },
      {
        id: "copy-relative-path",
        label: tr("files.copyRelativePath"),
        icon: "copy",
        onSelect: () => void copyText(relativeDisplayPath(selected, activeWorkspaceRoot())),
      },
      {
        id: "reveal",
        label: revealInExplorerDisabled() ? revealInExplorerDisabledLabel() : tr("files.revealInFinder"),
        icon: "external-link",
        disabled: revealInExplorerDisabled(),
        onSelect: () => void revealInSystemExplorer(selected),
      },
      {
        id: "terminal-here",
        label: tr("files.openTerminalHere"),
        icon: "terminal",
        onSelect: () => openTerminalAt(selected),
      },
    );
    if (!directory) {
      const downloadMode = fileDownloadMode();
      items.push({
        id: "download",
        label: downloadMode === null
          ? tr("files.downloadUnavailable")
          : tr(downloadMode === "share" ? "files.share" : "files.download"),
        icon: downloadMode === "share" ? "upload" : "download",
        disabled: downloadMode === null,
        onSelect: () => void downloadWorkspaceFile(selected),
      });
    }
    items.push({ id: "sep-2", label: "", separator: true });
  }
  items.push(
    {
      id: "rename",
      label: tr("common.rename"),
      icon: "edit",
      disabled: !hasSelection,
      accessibilityLabel: "Rename",
      onSelect: () => {
        if (target) selectedPath.set(target);
        startRename();
      },
    },
    {
      id: "review-diff",
      label: tr("files.reviewDiff"),
      icon: "git-branch",
      disabled: !hasSelection || !gitChanges()[selected],
      accessibilityLabel: "Review diff",
      onSelect: () => {
        if (selected) void openDiffReview(selected);
      },
    },
    {
      id: "delete",
      label: tr("common.delete"),
      icon: "trash",
      danger: true,
      confirmDelete: true,
      confirmAccessibilityLabel: "file-delete-confirm",
      disabled: !hasSelection,
      accessibilityLabel: "Delete",
      onSelect: () => {
        if (target) selectedPath.set(target);
        void removeSelected(target ?? selectedPath() ?? undefined);
      },
    },
  );
  return items;
}

function relativeDisplayPath(filePath: string, rootPath: string): string {
  const cleanRoot = rootPath.replace(/[\\/]+$/, "");
  if (cleanRoot) {
    if (filePath === cleanRoot) return basename(cleanRoot) || cleanRoot;
    if (filePath.startsWith(`${cleanRoot}/`) || filePath.startsWith(`${cleanRoot}\\`)) {
      return filePath.slice(cleanRoot.length + 1);
    }
  }
  return filePath;
}

function parentHintOf(filePath: string, rootPath: string): string {
  const rel = relativeDisplayPath(filePath, rootPath);
  const dir = dirnameOf(rel);
  return dir && dir !== "." ? dir : "";
}

/** Progressively clamps deep folder indentation so filenames stay readable at depth 10+. */
function explorerIndentLeft(depth: number): number {
  const safe = Math.max(0, depth);
  if (safe <= MAX_GUIDE_DEPTH) return 6 + safe * INDENT_STEP;
  return Math.min(160, 6 + MAX_GUIDE_DEPTH * INDENT_STEP + (safe - MAX_GUIDE_DEPTH) * 8);
}

function guideLevelsFor(depth: number): number[] {
  const count = Math.min(Math.max(0, depth), MAX_GUIDE_DEPTH);
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push(i);
  return out;
}

function decorationColor(letter: string | undefined): string {
  if (letter === "C") return stateColor("failed");
  if (letter === "U") return palette().textMuted;
  return palette().textSecondary;
}

function PendingEditBar() {
  return (
    <If when={pendingEdit()}>
      {edit => (
        <View
          style={{
            flexDirection: "column",
            gap: space.sm,
            paddingHorizontal: space.md,
            paddingVertical: space.md,
            borderBottomWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().panelRaised,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
            <Icon
              name={
                edit().mode === "directory"
                  ? "folder-plus"
                  : edit().mode === "rename"
                    ? "edit"
                    : "file-code"
              }
              size={12}
              color={palette().textSecondary}
            />
            <Text
              style={{
                ...textStyle("caption", { color: palette().text }),
                fontWeight: uiFontWeight("600"),
                flexShrink: 0,
              }}
            >
              {edit().mode === "rename"
                ? tr("files.renameTo")
                : edit().mode === "file"
                  ? tr("files.newFile")
                  : tr("files.newFolder")}
            </Text>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                ...textStyle("mono", { color: palette().textMuted }),
                numberOfLines: 1,
                textOverflow: "ellipsis-middle",
              }}
            >
              {tr("files.inDirectory", {
                path:
                  relativeDisplayPath(
                    edit().mode === "rename"
                      ? dirnameOf(edit().base) || activeWorkspaceRoot()
                      : edit().base,
                    activeWorkspaceRoot(),
                  ) || tr("files.rootDir"),
              })}
            </Text>
          </View>
          <InputBox
            size="sm"
            value={editValue()}
            placeholder={edit().mode === "rename" ? basename(edit().base) : tr("common.name")}
            accessibilityLabel="entry-name"
            autoFocus={true}
            onChange={value => editValue.set(value)}
            onSubmit={() => {
              if (editValue().trim()) void commitEdit(editValue());
            }}
            onKeyPress={event => {
              if (event.key === "Escape") cancelEdit();
            }}
          />
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Button
              label={tr("common.save")}
              variant="primary"
              size="xs"
              disabled={!editValue().trim()}
              onPress={() => void commitEdit(editValue())}
            />
            <Button
              label={tr("common.cancel")}
              variant="ghost"
              size="xs"
              onPress={cancelEdit}
            />
          </View>
        </View>
      )}
    </If>
  );
}

function InlineSearchModeToggle() {
  return <TabGroup size="sm" wrap value={searchMode()}
    items={[
      { value: "name", label: tr("files.searchNames"), testID: "search-mode-name" },
      { value: "content", label: tr("files.searchContents"), testID: "search-mode-content" },
    ]} onChange={mode => { searchMode.set(mode); void runFileSearch(); }} />;
}

/**
 * Calm collapsible changed-files banner above the tree: subtle branch label,
 * tabular count, and expandable diff-review list.
 */
function ChangedFiles(props: { compact?: boolean }) {
  return (
    <View
      style={{
        borderBottomWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvasSubtle,
      }}
    >
      <View
        role="button"
        accessibilityState={{ expanded: gitListOpen() }}
        onPress={() => gitListOpen.set(!gitListOpen())}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : 28,
          paddingHorizontal: props.compact ? space.sm : space.md,
          paddingVertical: space.xs,
          minWidth: 0,
          cursor: "pointer",
          userSelect: "none",
          ...paintTransition(MOTION_DURATION.fast),
        }}
        hoverStyle={{ backgroundColor: palette().panelHover }}
        activeStyle={{ opacity: 0.88 }}
        focusVisibleStyle={focusRingStyle()}
      >
        <View style={rotatingChevronStyle(gitListOpen())}>
          <Icon name="chevron-right" size={12} color={palette().textMuted} />
        </View>
        <Text
          style={{
            ...textStyle("caption", { color: palette().textSecondary, tabular: true }),
            fontWeight: uiFontWeight("600"),
            flexShrink: 0,
          }}
        >
          {`${tr("git.tabChanges")} ${formatCount(changedPaths().length)}`}
        </Text>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center" }}>
          <If when={gitStatus()?.current_branch ?? ""}>
            {branch => (
              <View
                tooltip={<TooltipBubble text={branch()} />}
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  maxWidth: "100%",
                  paddingHorizontal: space.xs,
                  overflow: "hidden",
                }}
              >
                <Text
                  style={{
                    minWidth: 0,
                    flexShrink: 1,
                    ...textStyle("mono", { color: palette().textMuted }),
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                  }}
                >
                  {branch()}
                </Text>
              </View>
            )}
          </If>
        </View>
        <Text
          style={{
            ...textStyle("caption", { color: palette().textMuted }),
            fontWeight: uiFontWeight("500"),
            flexShrink: 0,
          }}
        >
          {gitListOpen() ? tr("common.hide") : tr("common.show")}
        </Text>
      </View>
      <If when={gitListOpen()}>
        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: props.compact ? 120 : 176, minHeight: 0 }}>
          <View style={{ paddingHorizontal: space.xs, paddingBottom: space.xs, gap: 2 }}>
            <List<string> viewport="parent" each={changedPaths()} keyExtractor={path => path}
              estimatedItemSize={compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight}
              contentStyle={{ gap: space.hair }}>
              {path => <ChangedFileRow path={path()} />}
            </List>
          </View>
        </Scroll>
      </If>
    </View>
  );
}

function ChangedFileRow(props: { path: string }) {
  const decoration = computed(() => gitChanges()[props.path]);
  const relPath = computed(() => relativeDisplayPath(props.path, activeWorkspaceRoot()));
  const parentHint = computed(() => parentHintOf(props.path, activeWorkspaceRoot()));
  return (
    <DesignSystemProvider appearance={componentWorkbenchAppearance()}>
      <ActionItem layout="row" touch={compactLayout()} tooltip={<TooltipBubble text={relPath()} />}
        label={`changed-${basename(props.path)}`} selected={openFile()?.path === props.path}
        onPress={() => void openDiffReview(props.path)}>
        <Icon
          name={fileIconForPath(props.path, false, false)}
          size={14}
          color={fileIconColor(props.path, false, openFile()?.path === props.path)}
        />
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <Text
            style={{
              ...textStyle("caption", { color: palette().text }),
              fontWeight: uiFontWeight(openFile()?.path === props.path ? "600" : "500"),
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis-middle",
            }}
          >
            {basename(props.path)}
          </Text>
          <If when={parentHint()}>
            {dir => (
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  ...textStyle("caption", { color: palette().textMuted }),
                  numberOfLines: 1,
                  textOverflow: "ellipsis-start",
                }}
              >
                {dir()}
              </Text>
            )}
          </If>
        </View>
        <View
          style={{
            minWidth: space.lg,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <Text
            style={{
              ...textStyle("mono", { color: decorationColor(decoration()?.letter) }),
              fontWeight: "600",
            }}
          >
            {decoration()?.letter ?? "M"}
          </Text>
        </View>
      </ActionItem>
    </DesignSystemProvider>
  );
}

interface SearchRow {
  key: string;
  hit: SearchHit;
  /** A file header opens its first match. Only content searches show a count. */
  header: boolean;
  count?: number;
}

/** One native cell per header or match, even if all hits are in one file. */
const searchRows = computed(() => {
  const groups = new Map<string, SearchHit[]>();
  for (const hit of searchResults()) {
    const list = groups.get(hit.path);
    if (list) list.push(hit);
    else groups.set(hit.path, [hit]);
  }
  const rows: SearchRow[] = [];
  for (const [path, hits] of groups) {
    const header: SearchRow = { key: `file:${path}`, hit: hits[0]!, header: true };
    rows.push(header);
    const firstMatch = rows.length;
    for (const hit of hits) {
      if (hit.line !== undefined) rows.push({ key: `line:${hit.line}:${path}`, hit, header: false });
    }
    if (rows.length > firstMatch) header.count = hits.length;
  }
  return { rows, fileCount: groups.size };
});

/** One match line: the text before it, the match highlighted, the text after it. */
function SearchMatchRow(props: { hit: SearchHit; onOpen: () => void }) {
  const style = () => ({
    ...textStyle("mono"),
  });
  return (
    <DesignSystemProvider appearance={componentWorkbenchAppearance()}>
      <ActionItem layout="indented-row" touch={compactLayout()}
        label={`search-hit-${props.hit.name}:${props.hit.line ?? 0}`} onPress={props.onOpen}>
        <Text
          style={{
            minWidth: 28,
            ...textStyle("mono", { color: palette().textMuted, tabular: true }),
            textAlign: "right",
            flexShrink: 0,
          }}
        >
          {String(props.hit.line ?? "")}
        </Text>
        <Text style={{ flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis", ...style(), color: palette().textSecondary }}>
          {props.hit.previewBefore ?? ""}
          <Text
            style={{
              ...style(),
              color: palette().text,
              fontWeight: uiFontWeight("600"),
              backgroundColor: palette().accentSoft,
            }}
          >
            {props.hit.preview ?? ""}
          </Text>
          {props.hit.previewAfter ?? ""}
        </Text>
      </ActionItem>
    </DesignSystemProvider>
  );
}

function SearchResults(props: { compact?: boolean; onOpenDetail: () => void }) {
  async function openHit(hit: SearchHit): Promise<void> {
    pendingRevealLine.set(null);
    const scope = editorSelectionKey("");
    const path = await revealPath(hit.path);
    if (!path || scope !== editorSelectionKey("")) return;
    props.onOpenDetail();
    if (hit.line !== undefined) pendingRevealLine.set({ key: editorSelectionKey(path), line: hit.line });
  }

  return (
    <View
      style={{
        borderBottomWidth: 1,
        borderColor: palette().borderSubtle,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.xs,
          paddingHorizontal: space.md,
          paddingTop: space.xs,
          paddingBottom: space.xs,
        }}
      >
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            ...textStyle("caption", { color: palette().textMuted, tabular: true }),
            fontWeight: uiFontWeight("600"),
            numberOfLines: 1,
          }}
        >
          {searchTruncated()
            ? tr("files.searchTruncated", { count: formatCount(searchResults().length) })
            : searchMode() === "content"
              ? tr("files.searchSummary", {
                  matches: formatPlural(searchResults().length, "format.matchOne", "format.matchOther"),
                  files: formatCount(searchRows().fileCount),
                })
              : formatPlural(searchResults().length, "format.matchOne", "format.matchOther")}
        </Text>
        <If when={searchRunning()}>
          <Spinner size={12} />
        </If>
        <IconButton
          icon="close"
          size="xs"
          iconSize={12}
          tooltip={tr("files.clearResults")}
          accessibilityLabel="clear-file-search-results"
          onPress={clearFileSearchResults}
        />
      </View>
      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: props.compact ? 160 : 280, minHeight: 0 }}>
        <View style={{ paddingHorizontal: space.xs, paddingBottom: space.xs, paddingTop: 2, gap: 2 }}>
          <List<SearchRow> viewport="parent" each={searchRows().rows} keyExtractor={row => row.key}
            estimatedItemSize={compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight}
            contentStyle={{ gap: space.hair }}>
            {row => (
              <If when={row().header} else={<SearchMatchRow hit={row().hit} onOpen={() => void openHit(row().hit)} />}>
                <View
                  role="button"
                  tooltip={<TooltipBubble text={relativeDisplayPath(row().hit.path, activeWorkspaceRoot())} />}
                  onPress={() => void openHit(row().hit)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.xs,
                    minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : 28,
                    paddingHorizontal: space.sm,
                    borderRadius: radii.xs,
                    cursor: "pointer",
                    userSelect: "none",
                    ...paintTransition(MOTION_DURATION.fast),
                  }}
                  hoverStyle={{ backgroundColor: palette().panelHover }}
                  focusVisibleStyle={focusRingStyle()}
                >
                  <Icon
                    name={fileIconForPath(row().hit.path, false, false)}
                    size={14}
                    color={fileIconColor(row().hit.path, false, false)}
                  />
                  <Text
                    style={{
                      ...textStyle("label", { color: palette().text }),
                      fontWeight: uiFontWeight("500"),
                      flexShrink: 0,
                      maxWidth: "60%",
                      numberOfLines: 1,
                      textOverflow: "ellipsis-middle",
                    }}
                  >
                    {basename(row().hit.path)}
                  </Text>
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      ...textStyle("caption", { color: palette().textMuted }),
                      numberOfLines: 1,
                      textOverflow: "ellipsis-start",
                    }}
                  >
                    {parentHintOf(row().hit.path, activeWorkspaceRoot())}
                  </Text>
                  <If when={row().count !== undefined}>
                    <Text
                      style={{
                        ...textStyle("caption", { color: palette().textMuted, tabular: true }),
                        flexShrink: 0,
                      }}
                    >
                      {formatCount(row().count ?? 0)}
                    </Text>
                  </If>
                </View>
              </If>
            )}
          </List>
        </View>
      </Scroll>
    </View>
  );
}

/** NSH delivers an OS drop to the closest registered view once. */
function explorerDropTarget(directory: () => string, hovered: Signal<string | null>) {
  return {
    enter: () => hovered.set(directory()),
    leave: () => { if (hovered() === directory()) hovered.set(null); },
    receive: (event: { uris: string[] }) => {
      hovered.set(null);
      void importDroppedFiles(event.uris, directory());
    },
  };
}

function renderExplorerRow(
  entry: TreeEntry,
  touch: boolean,
  hovered: Signal<string | null>,
  onContext: (path: string, pos: Point) => void,
) {
  const placeholder = entry.disabled && entry.id.endsWith(PLACEHOLDER_SUFFIX);
  const directory = () => fileImportDirectory(placeholder ? entry.id.slice(0, -PLACEHOLDER_SUFFIX.length) : entry.id);
  const drop = explorerDropTarget(directory, hovered);
  if (placeholder) {
    return (
      <View
        onFileDragEnter={drop.enter}
        onFileDragLeave={drop.leave}
        onFileDrop={canImportNativeFiles() ? drop.receive : undefined}
        style={{
          minHeight: 24,
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingLeft: explorerIndentLeft(entry.depth) + 18,
          paddingRight: space.sm,
          paddingVertical: 0,
        }}
      >
        <Spinner size={12} />
        <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
          {tr("common.loading")}
        </Text>
      </View>
    );
  }

  const guideLevels = guideLevelsFor(entry.depth);
  const contextTrigger = createContextMenuTrigger(pos => onContext(entry.id, pos));

  return (
    <View
      accessibilityLabel={`explorer-row-${entry.label}`}
      onFileDragEnter={drop.enter}
      onFileDragLeave={drop.leave}
      onFileDrop={canImportNativeFiles() ? drop.receive : undefined}
      onContextMenu={contextTrigger.onContextMenu}
      onLongPress={contextTrigger.onLongPress}
      style={{
        position: "relative",
        minHeight: touch ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        paddingLeft: explorerIndentLeft(entry.depth),
        paddingRight: touch ? space.xs : space.sm,
        paddingVertical: 0,
        borderRadius: radii.md,
        borderCurve: "continuous",
        backgroundColor: hovered() === entry.id ? palette().accentSoft
          : selectedPath() === entry.id ? palette().panelHover : "transparent",
        cursor: entry.disabled ? "default" : "pointer",
        userSelect: "none",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={touchAwareHoverStyle({
        backgroundColor: hovered() === entry.id ? palette().accentSoft
          : selectedPath() === entry.id ? palette().panelHover : palette().surfaceSubtle,
      })}
      activeStyle={{ backgroundColor: palette().panelHover }}
    >
      <If when={guideLevels.length > 0}>
        <Each of={guideLevels} key={level => level}>
          {level => (
            <View
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 13 + level() * INDENT_STEP,
                width: 1,
                backgroundColor: palette().borderSubtle,
                pointerEvents: "none",
              }}
            />
          )}
        </Each>
      </If>
      <View
        style={{
          width: 14,
          height: 14,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <If when={entry.folder || knownDirectoryPaths().has(entry.id)}>
          <View style={rotatingChevronStyle(expandedDirSet().has(entry.id))}>
            <Icon
              name="chevron-right"
              size={12}
              color={selectedPath() === entry.id ? palette().accent : palette().textMuted}
            />
          </View>
        </If>
      </View>
      <Icon
        name={fileIconForPath(
          entry.id,
          entry.folder || knownDirectoryPaths().has(entry.id),
          expandedDirSet().has(entry.id),
        )}
        size={14}
        color={fileIconColor(
          entry.id,
          entry.folder || knownDirectoryPaths().has(entry.id),
          selectedPath() === entry.id,
        )}
      />
      <Text
        style={{
          flex: 1,
          minWidth: 0,
          ...textStyle("label", {
            color:
              selectedPath() === entry.id
                ? palette().text
                : entry.disabled
                  ? palette().textMuted
                  : entry.folder || knownDirectoryPaths().has(entry.id)
                    ? palette().text
                    : palette().textSecondary,
          }),
          fontWeight:
            uiFontWeight(selectedPath() === entry.id
              ? "600"
              : entry.folder || knownDirectoryPaths().has(entry.id)
                ? "500"
                : "400"),
          numberOfLines: 1,
          textOverflow: "ellipsis-middle",
        }}
      >
        {entry.label}
      </Text>
      <If when={gitChanges()[entry.id]?.letter ?? ""}>
        {letter => (
          <View
            style={{
              minWidth: space.lg,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <Text
              style={{
                ...textStyle("mono", { color: decorationColor(letter()) }),
                fontWeight: "600",
              }}
            >
              {letter()}
            </Text>
          </View>
        )}
      </If>
      <If
        when={
          (entry.folder || knownDirectoryPaths().has(entry.id)) &&
          !gitChanges()[entry.id] &&
          hasChangedDescendant(entry.id)
        }
      >
        <View
          style={{
            width: 4,
            height: 4,
            borderRadius: radii.pill,
            backgroundColor: palette().textMuted,
            flexShrink: 0,
          }}
        />
      </If>
      <If when={touch && !entry.disabled}>
        <IconButton
          icon="more"
          size="xs"
          boxSize={28}
          iconSize={14}
          accessibilityLabel={`explorer-row-more-${entry.label}`}
          onPress={() => onContext(entry.id, { x: 0, y: 0 })}
        />
      </If>
    </View>
  );
}

function FileTree(props: {
  compact?: boolean;
  width: number;
  stacked?: boolean;
  onOpenDetail: () => void;
}) {
  const fileActionsMenuOpen = signal(false);
  const fileActionsAnchor = signal<ViewRef | null>(null);
  const treeContextPos = signal<Point | null>(null);
  const treeContextOpen = signal(false);
  const treeContextTarget = signal<string | null>(null);
  const treeFocused = signal(false);

  effect(() => {
    if (!treeFocused() || pendingEdit() || codeEditorFocused() || markdownVisualFocused()) return;
    const stops: Array<() => void> = [];
    try {
      stops.push(keymap.bind("mod+c", () => {
        const target = selectedPath();
        if (target) copyWorkspacePath(target);
      }, { when: "always", overFocused: true }));
      stops.push(keymap.bind("mod+v", () => {
        if (canPasteFiles()) void pasteFromClipboard(selectedPath());
      }, { when: "always", overFocused: true }));
    } catch {
      // Headless or mobile runtimes without desktop keymap bindings.
    }
    return () => {
      for (const stop of stops) stop();
    };
  });
  const hoveredDirectory = signal<string | null>(null);
  const rootDrop = explorerDropTarget(activeWorkspaceRoot, hoveredDirectory);
  let rowContextHandled = false;
  let treeRef: TreeRef | null = null;
  const rootContextTrigger = createContextMenuTrigger(pos => {
    // A row already claimed this press; the empty space below the rows is the root.
    if (rowContextHandled) {
      rowContextHandled = false;
      return;
    }
    treeContextTarget.set(null);
    treeContextPos.set(pos);
    treeContextOpen.set(true);
  });

  // "Locate in file tree": scroll to the row once the tree is mounted and shows it.
  effect(() => {
    const target = treeLocateRequest();
    if (!target) return;
    treeItems();
    const frame = requestAnimationFrame(() => {
      if (treeLocateRequest() !== target || !treeRef) return;
      treeLocateRequest.set(null);
      try {
        treeRef.revealItem(target);
      } catch {
        // The row may have gone with a workspace switch.
      }
    });
    cleanup(() => cancelAnimationFrame(frame));
  });

  const rootLoaded = () => {
    const root = activeWorkspaceRoot();
    return Boolean(root && root in dirChildren());
  };

  const watchFailureHint = () => {
    const state = fileWatchState();
    return state.kind === "failed" ? state.hint : undefined;
  };
  return (
    <View
      style={{
        width: props.stacked ? "100%" : props.width,
        minWidth: 0,
        minHeight: 0,
        flex: props.stacked ? 1 : undefined,
        flexShrink: props.stacked ? 1 : 0,
        overflow: "hidden",
        flexDirection: "column",
        backgroundColor: palette().canvas,
      }}
    >
      <View style={{ paddingHorizontal: space.md, paddingBottom: compactLayout() ? space.xs : space.sm, gap: compactLayout() ? 0 : space.xs }}>
        <View style={{ ...toolBarStyle(), paddingHorizontal: 0 }}>
          <Text
            style={{
              ...textStyle("label"),
              fontWeight: uiFontWeight("600"), flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis",
            }}
          >
            {tr("files.explorer")}
          </Text>
          <Text
            style={{
              ...textStyle("caption", { color: palette().textMuted, tabular: true }),
              flexShrink: 0,
            }}
          >
            {formatCount(treeItems().length)}
          </Text>
          <View style={{ flex: 1, minWidth: 0 }} />
          <If when={fileWatchState().kind === "unsupported"}>
            <View
              accessibilityLabel="file-watch-unsupported"
              tooltip={<TooltipBubble text={tr("files.watchUnsupportedHint")} />}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              <Text
                style={{
                  ...textStyle("caption", { color: palette().warning }),
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {tr("files.watchUnsupported")}
              </Text>
            </View>
          </If>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
            <IconButton
              icon="plus"
              size={compactLayout() ? "md" : "xs"}
              iconSize={compactLayout() ? undefined : 12}
              tooltip={tr("files.newFile")}
              accessibilityLabel="file-quick-new"
              onPress={() => startCreate("file")}
            />
            <IconButton
              icon="refresh"
              size={compactLayout() ? "md" : "xs"}
              iconSize={compactLayout() ? undefined : 12}
              tooltip={tr("files.refreshExplorer")}
              accessibilityLabel="Refresh"
              onPress={() => void refreshDirectory(activeWorkspaceRoot())}
            />
            <View ref={el => fileActionsAnchor.set(el)} style={{ flexShrink: 0 }}>
              <IconButton
                icon="more"
                size={compactLayout() ? "md" : "xs"}
                iconSize={compactLayout() ? undefined : 12}
                active={fileActionsMenuOpen()}
                tooltip={tr("files.fileActions")}
                accessibilityLabel="file-actions-menu"
                onPress={() => fileActionsMenuOpen.set(!fileActionsMenuOpen())}
              />
            </View>
          </View>
        </View>

        <View style={{ flexDirection: props.stacked ? "row" : "column", flexWrap: props.stacked ? "wrap" : "nowrap",
          alignItems: props.stacked ? "center" : "stretch", gap: space.sm }}>
          <InputBox
            size="sm"
            leadingIcon="search"
            clearable={true}
            clearLabel={tr("common.clearSearch")}
            value={searchQuery()}
            placeholder={
              searchMode() === "content"
                ? tr("files.searchContentPlaceholder")
                : tr("files.searchPlaceholder")
            }
            accessibilityLabel="file-search"
            surface="filter"
            style={{ flex: props.stacked ? 1 : undefined, minWidth: 120 }}
            onChange={setFileSearchQuery}
            onSubmit={() => void runFileSearch()}
          />
          <InlineSearchModeToggle />
        </View>
        <WorkspaceIndexStatus workspace={activeWorkspace()} deviceId={deviceContext()} />

        {/* Optional content match toggles (only shown when searching or in content mode) */}
        <If when={searchMode() === "content" || searchQuery().trim()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <FindToggle
              label="Aa"
              a11y="file-search-case"
              tooltip={tr("files.matchCase")}
              active={searchCaseSensitive()}
              onPress={() => {
                searchCaseSensitive.set(!searchCaseSensitive());
                scheduleFileSearch();
              }}
            />
            <FindToggle
              label="ab"
              a11y="file-search-word"
              tooltip={tr("files.matchWholeWord")}
              active={searchWholeWord()}
              onPress={() => {
                searchWholeWord.set(!searchWholeWord());
                scheduleFileSearch();
              }}
            />
            <FindToggle
              label=".*"
              a11y="file-search-regex"
              tooltip={tr("files.useRegex")}
              active={searchRegex()}
              onPress={() => {
                searchRegex.set(!searchRegex());
                scheduleFileSearch();
              }}
            />
          </View>
        </If>

        <If when={fileWatchState().kind === "failed"}>
          <FloatingNotice tone="warning" persistent group="file-watch-failure"
            title={watchFailureHint() ? tr("files.watchFailed") : undefined}
            message={watchFailureHint() || tr("files.watchFailed")}
            action={<Button label={tr("files.watchRetry")} accessibilityLabel="file-watch-retry"
              variant="secondary" size="xs" onPress={() => void retryFileWatch()} />} />
        </If>

        <If when={confirmingDelete()}>
          {target => (
            <InlineConfirmBar
              message={tr("files.deleteConfirm", { name: basename(target()) })}
              confirmLabel={tr("common.confirmDelete")}
              cancelLabel={tr("common.cancel")}
              danger={true}
              onConfirm={() => void removeSelected()}
              onCancel={cancelDelete}
            />
          )}
        </If>
      </View>

      <DropdownMenu
        open={fileActionsMenuOpen()}
        anchor={fileActionsAnchor()}
        align="end"
        items={fileMenuItems()}
        onClose={() => fileActionsMenuOpen.set(false)}
      />

      <PendingEditBar />
      <If when={changedPaths().length > 0}>
        <ChangedFiles compact={props.compact} />
      </If>
      <If when={searchResults().length > 0}>
        <SearchResults compact={props.compact} onOpenDetail={props.onOpenDetail} />
      </If>
      <If when={searchFoundNothing()}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            borderBottomWidth: 1,
            borderColor: palette().borderSubtle,
          }}
        >
          <Text style={{ flex: 1, minWidth: 0, ...textStyle("caption", { color: palette().textMuted }) }}>
            {tr("files.findNoResults")}
          </Text>
          <Button
            label={tr("common.clearSearch")}
            size="xs"
            variant="ghost"
            accessibilityLabel="clear-empty-file-search"
            onPress={() => setFileSearchQuery("")}
          />
        </View>
      </If>
      <View
        accessibilityLabel="explorer-drop-area"
        onFileDragEnter={rootDrop.enter}
        onFileDragLeave={rootDrop.leave}
        onFileDrop={activeWorkspaceRoot() && canImportNativeFiles() ? rootDrop.receive : undefined}
        style={{
          flex: 1, minHeight: 0, overflow: "hidden",
          backgroundColor: hoveredDirectory() === activeWorkspaceRoot() ? palette().accentSoft : "transparent",
        }}
        onContextMenu={rootContextTrigger.onContextMenu}
        onLongPress={rootContextTrigger.onLongPress}
      >
        <If
          when={Boolean(activeWorkspace())}
          else={
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.lg }}>
              <EmptyStateCard
                icon="folder"
                title={tr("git.noWorkspaceTitle")}
                subtitle={tr("git.noWorkspaceSubtitle")}
              />
            </View>
          }
        >
          <If
            when={rootLoaded()}
            else={
              <View
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  flexDirection: "row",
                  gap: space.sm,
                  padding: space.lg,
                }}
              >
                <Spinner size={14} />
                <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
                  {tr("common.loading")}
                </Text>
              </View>
            }
          >
            <Tree
              ref={ref => {
                treeRef = ref;
              }}
              onFocusIn={() => treeFocused.set(true)}
              onFocusOut={() => treeFocused.set(false)}
              items={treeItems()}
              expanded={expandedDirs()}
              selected={selectedPath()}
              reveal={false}
              renderItem={entry =>
                renderExplorerRow(entry, compactLayout(), hoveredDirectory, (path, pos) => {
                  rowContextHandled = true;
                  treeContextTarget.set(path);
                  treeContextPos.set(pos);
                  treeContextOpen.set(true);
                })
              }
              itemClass="group rounded-md focus-visible:outline-2 focus-visible:outline-ring"
              itemStyle={{
                color: palette().text,
                fontSize: textSize(13),
                paddingVertical: 0,
                paddingHorizontal: 0,
                minHeight: 0,
              }}
              listStyle={{ padding: space.sm, gap: layout.navItemGap }}
              style={{ flex: 1, minHeight: 0 }}
              onExpandedChange={event => {
                const next = new Set(event.expanded);
                for (const directory of expandedDirs()) {
                  if (!next.has(directory)) void setExpanded(directory, false);
                }
                const current = expandedDirSet();
                for (const directory of next) {
                  if (!current.has(directory)) void setExpanded(directory, true, { refresh: true });
                }
              }}
              onExpand={event => {
                if (event.id.endsWith(PLACEHOLDER_SUFFIX) || expandedDirs().includes(event.id)) return;
                void setExpanded(event.id, true, { refresh: true });
              }}
              onSelectedChange={event => {
                selectedPath.set(event.selected);
                if (!knownDirectoryPaths().has(event.selected)) {
                  props.onOpenDetail();
                  void openFileAt(event.selected);
                }
              }}
              onAction={event => {
                if (!knownDirectoryPaths().has(event.id)) {
                  props.onOpenDetail();
                  void openFileAt(event.id);
                }
              }}
            />
          </If>
        </If>
      </View>
      <If when={fileTransfers().length > 0}>
        <FileTransfersStrip />
      </If>
      <ContextMenuOverlay
        open={treeContextOpen()}
        position={treeContextPos()}
        items={fileMenuItems(treeContextTarget())}
        onClose={() => treeContextOpen.set(false)}
      />
    </View>
  );
}

/** Active imports and downloads share the meter below the tree. */
function FileTransfersStrip() {
  return (
    <View
      accessibilityLabel="file-transfers"
      style={{
        flexShrink: 0,
        gap: space.xs,
        paddingHorizontal: space.sm,
        paddingVertical: space.xs,
        borderTopWidth: 1,
        borderColor: palette().borderSubtle,
      }}
    >
      <Each of={fileTransfers()} key={item => item.id}>
        {item => {
          const percent = () => {
            const { done, total } = item();
            return total > 0 ? Math.min(100, Math.max(0, Math.floor((done / total) * 100))) : 0;
          };
          const detail = () => {
            const { done, total } = item();
            if (total <= 0) return done > 0 ? formatBytes(done) : tr("transfer.starting");
            return `${tr("transfer.progress", { percent: percent() })} · ${formatBytes(done)} / ${formatBytes(total)}`;
          };
          return (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <If when={item().total > 0} else={<Spinner size={14} />}>
                <Icon name={item().direction === "import" ? "upload" : "download"} size={14} color={palette().textMuted} />
              </If>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      ...textStyle("caption", { color: palette().text }),
                      numberOfLines: 1,
                      textOverflow: "ellipsis-middle",
                    }}
                  >
                    {item().name}
                  </Text>
                  <Text style={{ flexShrink: 0, ...textStyle("caption", { color: palette().textMuted, tabular: true }) }}>
                    {detail()}
                  </Text>
                </View>
                <If when={item().total > 0}>
                  <ProgressBar size="sm" value={percent()} accessibilityLabel={item().name} accessibilityValueText={detail()} />
                </If>
              </View>
              <If when={item().cancellable}>
                <IconButton
                  icon="close"
                  size="xs"
                  tooltip={tr("transfer.stop")}
                  accessibilityLabel="file-download-cancel"
                  onPress={() => cancelFileDownload(item().id)}
                />
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function tabMenuItems(path: string): DropdownMenuItem[] {
  return [
    {
      id: "tab-close",
      label: tr("files.closeTab"),
      icon: "close",
      onSelect: () => requestCloseTab(path),
    },
    {
      id: "tab-close-others",
      label: tr("files.closeOtherTabs"),
      icon: "copy-x",
      disabled: openFilePaths().length < 2,
      onSelect: () => closeOtherTabs(path),
    },
    { id: "tab-sep", label: "", separator: true },
    {
      id: "tab-copy-path",
      label: tr("files.copyPath"),
      icon: "copy",
      onSelect: () => void copyText(path),
    },
    {
      id: "tab-copy-relative",
      label: tr("files.copyRelativePath"),
      icon: "copy",
      onSelect: () => void copyText(relativeDisplayPath(path, activeWorkspaceRoot())),
    },
    {
      id: "tab-locate",
      label: tr("files.locateInTree"),
      icon: "folder-open",
      onSelect: () => void locateInFileTree(path),
    },
    {
      id: "tab-reveal",
      label: revealInExplorerDisabled() ? revealInExplorerDisabledLabel() : tr("files.revealInFinder"),
      icon: "external-link",
      disabled: revealInExplorerDisabled(),
      onSelect: () => void revealInSystemExplorer(path),
    },
  ];
}

/**
 * One flat editor tab: no box, a 2 px accent under the active one, the file's
 * icon, a persistent dirty indicator alongside an always-reachable close button
 * on touch/phone and active/hovered tabs, middle-click to close, and context menu.
 */
/** Width of the open-file tab strip, so each tab's name can use its share of it. */
const tabStripWidth = signal(0);

/**
 * The widest a tab's name may be: its share of the strip (all names in full
 * when they fit), never under a readable minimum; past that the strip scrolls.
 */
function tabLabelMaxWidth(compact: boolean): number {
  const count = Math.max(1, openFilePaths().length);
  const strip = tabStripWidth();
  const floor = compact ? 72 : 96;
  const ceiling = compact ? 200 : 420;
  // Icon, gaps, padding and the close button around the name.
  const chrome = 64;
  if (!(strip > 0)) return compact ? 120 : 180;
  return Math.max(floor, Math.min(ceiling, Math.floor(strip / count) - chrome));
}

function OpenFileTabChip(props: {
  path: string;
  compact?: boolean;
  onContext: (path: string, pos: Point) => void;
}) {
  const hovered = signal(false);
  const chipRef = signal<ViewRef | null>(null);
  const active = () => openFile()?.path === props.path;
  const dirty = () => isDirtyPath(props.path);
  const showClose = () => compactLayout() || Boolean(props.compact) || hovered() || active();
  const tabContextTrigger = createContextMenuTrigger(pos => props.onContext(props.path, pos));

  effect(() => {
    if (!active()) return;
    const node = chipRef();
    if (!node) return;
    try {
      node.reveal({ horizontal: "nearest", animated: false });
    } catch {
      // Tab layout may not be measured yet on initial mount.
    }
  });

  return (
    <View
      ref={el => chipRef.set(el)}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onMouseUp={onMiddleClick(() => requestCloseTab(props.path))}
      onContextMenu={tabContextTrigger.onContextMenu}
      style={{
        boxSizing: "border-box",
        position: "relative",
        ...documentTabStyle(active()),
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={touchAwareHoverStyle({
        backgroundColor: active() ? palette().panelHover : palette().surfaceSubtle,
      })}
    >
      <DocumentTabSurface active={active()} testID="file-tab-surface" />
      <View
        role="tab"
        tooltip={compactLayout() ? undefined : <TooltipBubble text={relativeDisplayPath(props.path, activeWorkspaceRoot())} />}
        accessibilityLabel={`file-tab-${basename(props.path)}`}
        accessibilityState={{ selected: active() }}
        onPress={() => {
          if (!active()) void openFileAt(props.path);
        }}
        onLongPress={tabContextTrigger.onLongPress}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          height: compactLayout() ? layout.touchTarget : "100%",
          minWidth: compactLayout() ? layout.touchTarget : undefined,
          paddingLeft: compactLayout() ? space.md : 0,
          // The cap sits on the row: a label's own maxWidth does not bound the
          // tab's size inside the horizontal scroll, which leaves blank space.
          // 20 = icon, gap and padding; the unsaved dot adds its own 10.
          maxWidth: tabLabelMaxWidth(Boolean(props.compact)) + 20 + (dirty() ? 10 : 0),
          paddingRight: 2,
          cursor: "pointer",
          userSelect: "none",
        }}
        focusVisibleStyle={focusRingStyle()}
      >
        <Icon
          name={fileIconForPath(props.path, false, false)}
          size={13}
          color={fileIconColor(props.path, false, active())}
        />
        <Text
          style={{
            flexShrink: 1,
            minWidth: 0,
            ...textStyle("caption", {
              color: active() ? palette().text : palette().textSecondary,
            }),
            fontWeight: uiFontWeight(active() ? "600" : "500"),
            textDecorationLine: changedOnDisk()[props.path] === "deleted" ? "line-through" : "none",
            numberOfLines: 1,
            textOverflow: "ellipsis-middle",
          }}
        >
          {basename(props.path) || props.path}
        </Text>
        <If when={dirty()}>
          <View
            accessibilityLabel={`file-tab-dirty-${basename(props.path)}`}
            style={{
              width: 6,
              height: 6,
              borderRadius: radii.pill,
              backgroundColor: palette().accent,
              flexShrink: 0,
            }}
          />
        </If>
      </View>
      <View
        style={{
          width: compactLayout() ? layout.touchTarget : 20,
          height: compactLayout() ? layout.touchTarget : 20,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          opacity: showClose() ? 1 : 0,
          pointerEvents: showClose() ? "auto" : "none",
          ...paintTransition(MOTION_DURATION.fast),
        }}
      >
        <IconButton
          icon="close"
          size="xs"
          boxSize={compactLayout() ? layout.touchTarget : 20}
          iconSize={11}
          shape="circle"
          tooltip={compactLayout() ? undefined : tr("files.closeTab")}
          accessibilityLabel={`close-file-tab-${basename(props.path)}`}
          onPress={() => requestCloseTab(props.path)}
        />
      </View>
    </View>
  );
}

function OpenFileTabStrip(props: { compact?: boolean }) {
  const tabContextPath = signal<string | null>(null);
  const tabContextPos = signal<Point | null>(null);
  return (
    <If
      when={openFilePaths().length > 0}
      else={<View style={{ flex: 1 }} />}
    >
      <Scroll
        wheelLineHeight={desktopWheelLineHeight()}
        smoothWheel
        horizontal
        onLayout={event => tabStripWidth.set(Math.round(event.bounds.size.width))}
        style={{ flex: 1, minWidth: 0, alignSelf: "stretch", overflow: "hidden" }}
        scrollbar={false}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.xs, height: "100%" }}>
          <Each of={openFilePaths()} key={path => path}>
            {path => (
              <OpenFileTabChip
                path={path()}
                compact={props.compact}
                onContext={(target, pos) => {
                  tabContextPath.set(target);
                  tabContextPos.set(pos);
                }}
              />
            )}
          </Each>
        </View>
      </Scroll>
      <ContextMenuOverlay
        open={tabContextPath() !== null}
        position={tabContextPos()}
        items={tabMenuItems(tabContextPath() ?? "")}
        onClose={() => tabContextPath.set(null)}
      />
    </If>
  );
}

const editorRef = signal<EditorRef | null>(null);
const editorFocused = signal(false);
const editorCursor = signal<{ line: number; column: number; selectedLines: number } | null>(null);
const editorSelection = signal<{ key: string; range: EditorSelection } | null>(null);

function editorSelectionKey(path: string): string {
  return JSON.stringify([deviceContext(), activeWorkspaceId(), path]);
}

const editorDocumentKey = computed(() => editorSelectionKey(openFile()?.path ?? ""));

const detectedEditorLanguage = computed(() => {
  const file = openFile();
  if (file?.kind === "code") return inferCodeLanguage(file.path) ?? file.language;
  return file?.kind === "markdown" ? "markdown" : "text";
});

const sourceEditorLanguage = computed(() => activeFileEditorOptions()?.language ?? detectedEditorLanguage());
const latexPreviewOnly = () => activeFileEditorOptions()?.latex?.mode === "preview";

const sourceEditorIndentation = computed(() => {
  const override = activeFileEditorOptions()?.indentation;
  if (override) return override;
  const policy = activeFileEditorConfig()?.indentation;
  if (!policy) return null;
  // Draft keystrokes must not change the mode under the caret. Reloading the
  // file replaces the disk snapshot and recomputes the detected indentation.
  const file = openFile();
  return policy.detect && file ? guessEditorIndentation(file.content, policy.fallback) : policy.fallback;
});

const savedEditorSettings = computed(() =>
  JSON.stringify(Object.entries(settingsValues()).filter(([path]) => path.startsWith("editor."))),
);
const sourceFontSize = () => activeFileEditorConfig()?.fontSize ?? textSize(13);

function editorLanguageLabel(id: string): string {
  const language = resolveEditorLanguage(id) ?? id;
  return language === "Plain Text" ? tr("files.plainTextLanguage") : language;
}

function afterEditorOverlayCloses(action: (editor: EditorRef) => void): void {
  const editor = editorRef();
  const key = editorDocumentKey();
  if (!editor) return;
  // The overlay must leave the native window before focus moves to the
  // editor's own text input.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (editor === editorRef() && key === editorDocumentKey()) action(editor);
  }));
}

function addSelectedCodeToChat(): void {
  const file = openFile();
  const selection = editorSelection();
  const workspaceId = activeWorkspaceId();
  if (!file || !selection || selection.key !== editorSelectionKey(file.path)) return;
  const targetIsSplit = auxUsingSecondary() && Boolean(secondarySessionId());
  const targetWorkspace = targetIsSplit ? secondaryWorkspaceId() : activeSession()?.workspaceId ?? workspaceId;
  const targetDevice = targetIsSplit ? secondarySessionDevice() : activeSessionDevice();
  if ((targetIsSplit && !secondarySessionId()) ||
    (workspaceId && targetWorkspace && targetWorkspace !== workspaceId) ||
    (fleetActive() && targetDevice && targetDevice !== deviceContext())) {
    pushToast(tr("files.snippetDifferentWorkspace"), "warning");
    return;
  }
  const snippet = createCodeSnippetContext(file.path, basenameOfPath(file.path, isRemoteWorkspace()) || file.name,
    inferCodeLanguage(file.path) ?? file.language,
    editingContent() ?? file.content, selection.range);
  if (!snippet) return;
  const target = targetIsSplit ? secondaryComposerText : composerText;
  target.update(text => `${text}${text && !/\s$/.test(text) ? " " : ""}${codeSnippetPromptToken(snippet)} `);
  navigateScene("sessions");
  pushToast(tr("files.addedToChat", { name: codeSnippetLabel(snippet) }), "success");
}

function hasCodeSelection(): boolean {
  const selection = editorSelection();
  const path = openFile()?.path;
  return Boolean(editorRef() && path && selection?.key === editorSelectionKey(path));
}
const findOpen = signal(false);
const findInputRef = signal<InputRef | null>(null);
const findQuery = signal("");
const findCase = signal(false);
const findWord = signal(false);
const findRegex = signal(false);
const findResult = signal<EditorSearchResult | null>(null);
/** A line the editor should reveal once the file it belongs to is on screen. */
const pendingRevealLine = signal<{ key: string; line: number } | null>(null);
const activeRevealLine = computed(() => {
  const target = pendingRevealLine();
  const path = openFile()?.path;
  return target && path && selectedPath() === path && target.key === editorDocumentKey() ? target : null;
});

function openFind(): boolean {
  if (!editorRef() || latexPreviewOnly()) return false;
  if (findOpen()) {
    const input = findInputRef();
    input?.focus();
    const len = findQuery().length;
    if (len > 0) input?.setSelection(0, len);
    return true;
  }
  findOpen.set(true);
  return true;
}

function closeFind(): void {
  findOpen.set(false);
  findResult.set(null);
  editorRef()?.focus();
}

function FindToggle(props: { label: string; a11y: string; active: boolean; tooltip: string; onPress: () => void }) {
  return (
    <View
      role="checkbox"
      accessibilityLabel={props.a11y}
      accessibilityState={{ checked: props.active }}
      tooltip={<TooltipBubble text={props.tooltip} />}
      hitSlop={touchSlop(24)}
      onPress={props.onPress}
      style={{
        minWidth: 24,
        minHeight: compactLayout() ? 32 : 24,
        paddingHorizontal: space.xs,
        borderRadius: radii.xs,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: props.active ? palette().accentBorder : "transparent",
        backgroundColor: props.active ? palette().accentSoft : "transparent",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: props.active ? palette().accentSoft : palette().panelHover }}
      activeStyle={tactileActiveStyle(0.96)}
      focusVisibleStyle={focusRingStyle()}
    >
      <Text
        style={{
          ...textStyle("mono", {
            color: props.active ? palette().accent : palette().textSecondary,
          }),
          fontWeight: "600",
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

/** The editor's find bar: the Editor's own `search`, with case / word / regex and match count. */
function EditorFindBar() {
  const focused = signal(false);
  const composing = signal(false);
  cleanup(() => {
    focused.set(false);
    composing.set(false);
    findInputRef.set(null);
  });
  cleanup(registerEscapeDismiss(closeFind));
  effect(() => {
    if (!focused() || composing()) return;
    try {
      return keymap.bind("shift+enter", () => editorRef()?.run("findPrevious"), { when: "always", overFocused: true });
    } catch {
      return undefined;
    }
  });
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space.xs,
        paddingHorizontal: space.md,
        paddingVertical: space.xs,
        borderBottomWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvasSubtle,
      }}
    >
      <View style={{ flex: 1, minWidth: 140, maxWidth: 360 }}>
        <InputBox
          size="sm"
          leadingIcon="search"
          value={findQuery()}
          placeholder={tr("files.findPlaceholder")}
          accessibilityLabel="file-find-input"
          inputRef={node => findInputRef.set(node ?? null)}
          autoFocus={true}
          onFocus={() => focused.set(true)}
          onBlur={() => {
            focused.set(false);
            composing.set(false);
          }}
          onCompositionChange={active => composing.set(active)}
          onChange={value => findQuery.set(value)}
          onSubmit={() => {
            if (!composing()) editorRef()?.run("findNext");
          }}
          onKeyPress={event => {
            if (event.key === "Escape" && !composing()) closeFind();
          }}
        />
      </View>
      <FindToggle label="Aa" a11y="file-find-case" tooltip={tr("files.matchCase")} active={findCase()} onPress={() => findCase.set(!findCase())} />
      <FindToggle label="ab" a11y="file-find-word" tooltip={tr("files.matchWholeWord")} active={findWord()} onPress={() => findWord.set(!findWord())} />
      <FindToggle label=".*" a11y="file-find-regex" tooltip={tr("files.useRegex")} active={findRegex()} onPress={() => findRegex.set(!findRegex())} />
      <Text
        style={{
          minWidth: 64,
          ...textStyle("caption", {
            color: findResult()?.error ? palette().danger : palette().textMuted,
            tabular: true,
          }),
          numberOfLines: 1,
        }}
      >
        {findResult()?.error
          ? tr("files.findInvalidRegex")
          : !findQuery()
            ? ""
            : (findResult()?.count ?? 0) === 0
              ? tr("files.findNoResults")
              : (findResult()?.current ?? -1) < 0
                ? formatPlural(findResult()?.count ?? 0, "format.matchOne", "format.matchOther")
                : tr("files.findCount", {
                    current: (findResult()?.current ?? 0) + 1,
                    total: formatCount(findResult()?.count ?? 0),
                  })}
      </Text>
      <IconButton icon="chevron-up" size="xs" iconSize={12} tooltip={tr("files.findPrevious")} accessibilityLabel="file-find-previous" onPress={() => editorRef()?.run("findPrevious")} />
      <IconButton icon="chevron-down" size="xs" iconSize={12} tooltip={tr("files.findNext")} accessibilityLabel="file-find-next" onPress={() => editorRef()?.run("findNext")} />
      <IconButton icon="close" size="xs" iconSize={12} tooltip={tr("common.close")} accessibilityLabel="file-find-close" onPress={closeFind} />
    </View>
  );
}

function lineEndingOf(text: string): "LF" | "CRLF" {
  return text.includes("\r\n") ? "CRLF" : "LF";
}

function EditorLocationControl(props: { compact?: boolean }) {
  const anchor = signal<ViewRef | null>(null);
  const opened = signal(false);
  let field: InputRef | undefined;
  const query = signal("");
  const invalid = signal(false);
  const cursor = () => editorCursor() ?? { line: 1, column: 1, selectedLines: 0 };
  const close = () => opened.set(false);

  function open() {
    if (!editorRef()) return;
    const { line, column } = cursor();
    query.set(`${line}:${column}`);
    invalid.set(false);
    opened.set(true);
    if (field) {
      field.focus();
      field.setSelection(0, query().length);
    }
  }

  function returnToEditor(afterDismiss?: (editor: EditorRef) => void) {
    close();
    afterEditorOverlayCloses(editor => {
      if (opened()) return;
      afterDismiss?.(editor);
      editor.focus();
    });
  }

  function jump() {
    const editor = editorRef();
    const file = openFile();
    if (!editor || !file) return;
    const match = /^(\d+)(?:\s*:\s*(\d+))?$/.exec(query().trim());
    const lineNumber = Number(match?.[1]);
    const columnNumber = Number(match?.[2] ?? 1);
    if (!Number.isSafeInteger(lineNumber) || lineNumber < 1 ||
        !Number.isSafeInteger(columnNumber) || columnNumber < 1) {
      invalid.set(true);
      return;
    }
    const lines = (editingContent() ?? file.content).split(/\r?\n/);
    const line = Math.min(lineNumber, lines.length) - 1;
    const column = Math.min(columnNumber - 1, lines[line].length);
    const position = { line, column };
    returnToEditor(target => {
      target.setSelections([{ anchor: position, head: position }]);
      target.revealPosition(position, true);
    });
  }

  effect(() => {
    editorDocumentKey();
    editorRef();
    close();
  });
  bindShortcutById(
    "editor.goToLine",
    () => {
      if (!editorFocused()) return false;
      open();
      return true;
    },
    { active: editorFocused, overFocused: true },
  );

  return <>
    <View ref={node => anchor.set(node)} style={{ flexShrink: 0 }}>
      <Button label={cursor().selectedLines > 1
        ? tr("files.cursorWithLines", { line: cursor().line, column: cursor().column, lines: cursor().selectedLines })
        : tr("files.cursor", { line: cursor().line, column: cursor().column })}
        size={props.compact ? "sm" : "xs"} variant="ghost"
        tooltip={<TooltipBubble text={tr("files.goToLine")} shortcut={shortcutLabelFor("editor.goToLine")} />}
        accessibilityLabel="file-go-to-line" onPress={open} />
    </View>
    <PopupPresence when={opened()} onExitComplete={() => { field = undefined; }}>
      <PopupOverlay anchor={anchor()} placement="top" align="end" offset={space.xs} margin={space.sm}
        onPressOutside={close} onCancel={() => returnToEditor()}>
        <View style={{ ...menuSurfaceStyle(), ...popoverWidth(248), padding: space.sm, gap: space.sm }}>
          <InputBox label={tr("files.goToLine")} hint={tr("files.goToLineHint")}
            accessibilityLabel="file-go-to-line-input" size="sm" autoFocus={true}
            inputRef={input => { field = input; queueMicrotask(() => { if (opened()) input.setSelection(0, query().length); }); }}
            value={query()} error={invalid() ? tr("files.goToLineInvalid") : undefined}
            onChange={value => { query.set(value); invalid.set(false); }} onSubmit={jump} />
          <View style={{ alignItems: "flex-end" }}>
            <Button label={tr("common.go")} size="sm" variant="primary"
              accessibilityLabel="file-go-to-line-confirm" onPress={jump} />
          </View>
        </View>
      </PopupOverlay>
    </PopupPresence>
  </>;
}

function EditorStatusMenu(props: {
  label: string; title: string; id: string; compact?: boolean; items: DropdownMenuItem[]; disabled?: boolean;
}) {
  const anchor = signal<ViewRef | null>(null);
  const open = signal(false);
  return <View ref={node => anchor.set(node)} style={{ flexShrink: 0 }}>
    <Button label={props.label} tooltip={props.title} accessibilityLabel={props.id} disabled={props.disabled}
      size={props.compact ? "sm" : "xs"} variant="ghost" onPress={() => open.set(!open())} />
    <DropdownMenu open={open()} anchor={anchor()} placement="top" align="end"
      maxHeight={320} items={props.items} onClose={() => open.set(false)} />
  </View>;
}

function EditorEncodingMenu(props: { compact?: boolean }) {
  const current = (): EditorFileEncoding => openFile()?.byteIdentity?.encoding ??
    (openFile()?.content.startsWith("\ufeff") ? "utf8-bom" : "utf8");
  return <EditorStatusMenu compact={props.compact} id="file-encoding-menu" label={editorFileEncodings[current()]}
    title={tr(hasUnsavedEdit() ? "files.encodingPendingEdit" : "files.reopenWithEncoding")}
    disabled={hasUnsavedEdit() || fileSaving()}
    items={(Object.keys(editorFileEncodings) as EditorFileEncoding[]).map(encoding => ({
      id: encoding, label: editorFileEncodings[encoding], accessibilityLabel: `file-encoding-${encoding}`,
      active: encoding === current(),
      onSelect: () => void reopenWithEncoding(encoding).then(reopened => {
        if (reopened) afterEditorOverlayCloses(editor => editor.focus());
      }),
    }))} />;
}

function EditorStatusModes(props: { compact?: boolean }) {
  const language = () => resolveEditorLanguage(sourceEditorLanguage()) ?? sourceEditorLanguage();
  const indentation = () => sourceEditorIndentation() ?? defaultEditorIndentation(language());
  const indentLabel = (size: number, tabs: boolean) =>
    tr(tabs ? "files.indentTabs" : "files.indentSpaces", { count: formatCount(size) });
  const setIndentation = (indentation?: FileEditorOptions["indentation"]) => {
    setActiveFileEditorOptions({ indentation });
    afterEditorOverlayCloses(editor => editor.focus());
  };
  const indentationItems = (): DropdownMenuItem[] => [
    {
      id: "automatic", label: tr("files.useEditorIndentationSettings"),
      hint: activeFileEditorConfig()?.indentation.detect ? tr("settings.field.editorDetectIndentation") : undefined,
      accessibilityLabel: "file-indent-automatic", active: !activeFileEditorOptions()?.indentation,
      onSelect: () => setIndentation(),
    },
    ...[false, true].flatMap(hardTabs => Array.from({ length: 8 }, (_, index) => {
      const tabSize = index + 1;
      const current = activeFileEditorOptions()?.indentation;
      const id = `${hardTabs ? "tabs" : "spaces"}-${tabSize}`;
      return {
        id, label: indentLabel(tabSize, hardTabs), accessibilityLabel: `file-indent-${id}`,
        separator: tabSize === 1, active: current?.tabSize === tabSize && current?.hardTabs === hardTabs,
        onSelect: () => setIndentation({ tabSize, hardTabs }),
      };
    })),
  ];
  const languageItems = (): DropdownMenuItem[] => [
    {
      id: "automatic", label: tr("files.detectEditorLanguage"), hint: editorLanguageLabel(detectedEditorLanguage()),
      accessibilityLabel: "file-language-automatic", active: !activeFileEditorOptions()?.language,
      onSelect: () => setActiveFileEditorOptions({ language: undefined }),
    },
    ...editorLanguages.map(name => ({
      id: name, label: editorLanguageLabel(name), icon: name === "Plain Text" ? "file-text" as const : "file-code" as const,
      accessibilityLabel: `file-language-${name}`, separator: name === "Plain Text",
      active: activeFileEditorOptions()?.language === name,
      onSelect: () => setActiveFileEditorOptions({ language: name }),
    })),
  ];
  return <>
    <EditorStatusMenu compact={props.compact} id="file-indent-menu" title={tr("files.editorIndentation")}
      label={indentLabel(indentation().tabSize, indentation().hardTabs)} items={indentationItems()} />
    <EditorStatusMenu compact={props.compact} id="file-language-menu" title={tr("files.editorLanguageMode")}
      label={editorLanguageLabel(language())} items={languageItems()} />
  </>;
}

/** Line and column, selection, language, line ending and encoding, as an editor's status bar shows them. */
function EditorStatusBar(props: { compact?: boolean }) {
  const item = (text: string) => (
    <Text
      style={{
        ...textStyle("caption", { color: palette().textMuted, tabular: true }),
        numberOfLines: 1,
        flexShrink: 0,
      }}
    >
      {text}
    </Text>
  );
  return (
    <View
      style={{
        minHeight: props.compact ? WORKBENCH_TOUCH_MIN : 24,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: space.xs,
        paddingHorizontal: space.md,
        borderTopWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvasSubtle,
      }}
    >
      <If when={openFile()?.large}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1, minWidth: 0 }}>
          <Icon name="warning" size={12} color={palette().warning} />
          <Text
            style={{
              ...textStyle("caption", { color: palette().warning }),
              numberOfLines: 1,
              flexShrink: 1,
            }}
          >
            {tr("files.largeFileMode")}
          </Text>
        </View>
      </If>
      <View style={{ flex: 1 }} />
      <If when={hasCodeSelection()}>
        <Button label={tr("files.addToChat")} variant="ghost" size="xs" leadingIcon="message-circle"
          accessibilityLabel="file-add-selection-to-chat" onPress={addSelectedCodeToChat} />
      </If>
      <If when={editorRef()}><EditorLocationControl compact={props.compact} /></If>
      <If when={editorRef()}>
        <Each of={[editorDocumentKey()]} key={key => key}>{() => <EditorStatusModes compact={props.compact} />}</Each>
      </If>
      <If when={canReopenWithEncoding()}>
        <Each of={[editorDocumentKey()]} key={key => key}>{() => <EditorEncodingMenu compact={props.compact} />}</Each>
      </If>
      <If when={!props.compact}>
        <If when={openFile() && isEditableKind(openFile()!.kind)}>
          {item(lineEndingOf(openFile()?.content ?? ""))}
        </If>
        <If when={!editorRef()}>
          {item(openFile()?.kind === "diff" ? tr("files.diffTab")
            : inferCodeLanguage(openFile()?.path ?? "") || openFile()?.language || openFile()?.kind || "")}
        </If>
      </If>
    </View>
  );
}

function fileImageWorkspace(): MarkdownImageWorkspace | undefined {
  const workspaceId = activeWorkspaceId();
  return workspaceId ? { workspaceId, deviceId: deviceContext(), remote: isRemoteWorkspace() } : undefined;
}

/** A link in a Markdown preview: web/mailto links open outside, workspace/file:// links open here. */
function openMarkdownLink(url: string, documentPath: string): void {
  const remote = isRemoteWorkspace();
  const baseDir = dirnameOfPath(documentPath, remote) || activeWorkspaceRoot();
  const resolved = resolveWorkspaceMarkdownLink(url, baseDir, remote);
  if (resolved.kind === "external") {
    void openUrl(resolved.target).catch(() => undefined);
    return;
  }
  if (resolved.kind === "workspace") {
    void revealPath(resolved.target);
  }
}

/**
 * Decisions for a dirty tab, an encoding conversion, or a changed disk copy.
 * The controller that owns the editor presents the actions.
 */
function FileAttentionNotices() {
  return (
    <>
      <If when={confirmingCloseTab()}>
        {path => (
          <FloatingNotice group="file-close-dirty" tone="warning" dismissible={false}
            message={tr("files.closeDirtyConfirm", { name: basename(path()) })}
            action={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
              <If when={openFile()?.path === path()}>
                <Button label={tr("files.saveAndClose")} accessibilityLabel="file-save-and-close"
                  variant="primary" size="xs" loading={fileSaving()} onPress={() => void saveAndCloseTab(path())} />
              </If>
              <Button label={tr("files.discardAndClose")} variant="danger" size="xs" onPress={() => closeTab(path())} />
              <Button label={tr("common.cancel")} variant="ghost" size="xs" onPress={cancelCloseTab} />
            </View>} />
        )}
      </If>
      <If when={confirmingEncodingSave() === openFile()?.path ? confirmingEncodingSave() : null}>
        {path => <AttentionBar tone="warning" icon="warning" message={tr("files.encodingConvertConfirm")}
          actions={[
            { label: tr("files.saveAsUtf8"), a11y: "file-encoding-save-utf8", variant: "primary",
              onPress: () => confirmingCloseTab() === path()
                ? void saveAndCloseTab(path(), { convertEncoding: true })
                : void saveEditedFile({ convertEncoding: true }) },
            { label: tr("common.cancel"), a11y: "file-encoding-save-cancel", variant: "ghost", onPress: cancelEncodingSave },
          ]} />}
      </If>
      <If when={saveConflict() === openFile()?.path ? saveConflict() : null}>
        {path => (
          <AttentionBar
            tone="danger"
            icon="warning"
            message={tr("files.saveConflict", { name: basename(path()) })}
            actions={[
              {
                label: tr("files.overwrite"),
                a11y: "file-conflict-overwrite",
                variant: "danger",
                onPress: () => void saveEditedFile({ force: true }),
              },
              {
                label: tr("files.reloadFromDisk"),
                a11y: "file-conflict-reload",
                variant: "secondary",
                onPress: () => void reloadFromDisk(path()),
              },
              { label: tr("common.cancel"), a11y: "file-conflict-cancel", variant: "ghost", onPress: cancelSaveConflict },
            ]}
          />
        )}
      </If>
      <If when={openFile() && !saveConflict() ? changedOnDisk()[openFile()!.path] : undefined}>
        {state => (
          <AttentionBar
            tone="warning"
            icon="warning"
            message={
              state() === "deleted"
                ? tr("files.deletedOnDisk", { name: openFile()?.name ?? "" })
                : tr("files.changedOnDisk", { name: openFile()?.name ?? "" })
            }
            actions={[
              {
                label: state() === "deleted" ? tr("files.closeTab") : tr("files.reloadFromDisk"),
                a11y: "file-disk-reload",
                variant: "secondary",
                onPress: () => {
                  const path = openFile()?.path;
                  if (!path) return;
                  if (state() === "deleted") closeTab(path);
                  else void reloadFromDisk(path);
                },
              },
              {
                label: tr("files.keepMine"),
                a11y: "file-disk-keep",
                variant: "ghost",
                onPress: () => {
                  const path = openFile()?.path;
                  if (path) void keepDraftOverDisk(path);
                },
              },
            ]}
          />
        )}
      </If>
    </>
  );
}

interface AttentionAction {
  label: string;
  a11y: string;
  variant: "primary" | "secondary" | "ghost" | "danger";
  onPress: () => void;
}

function AttentionBar(props: {
  tone: "warning" | "danger";
  icon: IconName;
  message: string;
  actions: AttentionAction[];
}) {
  return (
    <FloatingNotice group={props.actions[0]?.a11y} tone={props.tone} icon={props.icon} message={props.message} persistent dismissible={false}
      action={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        <Each of={props.actions} key={action => action.a11y}>
          {action => <Button label={action().label} accessibilityLabel={action().a11y} variant={action().variant}
            size="xs" onPress={action().onPress} />}
        </Each>
      </View>} />
  );
}

function ReadOnlyPreviewBar(props: { file: OpenFile; compact?: boolean }) {
  const splitAvailable = () => !props.file.large && canSplitMarkdown(Boolean(props.compact));
  const reason = () => {
    if (props.file.large) return tr("files.largeFileMode");
    if (openPlan()?.kind === "plan") return "";
    const block = markdownBlock();
    if (block === "unavailable") return tr("doc.visualUnavailable");
    if (block === "fidelity") return tr("doc.readOnlyHtmlHint");
    return tr("doc.readOnlyRichHint");
  };
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
        paddingHorizontal: props.compact ? space.md : space.lg,
        paddingVertical: space.xs,
        borderBottomWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvasSubtle,
      }}
    >
      <Text
        accessibilityLabel={markdownBlock() ? "doc-readonly-hint" : "doc-rich-preview-hint"}
        style={{
          flex: 1,
          minWidth: 0,
          ...textStyle("caption", { color: palette().textMuted }),
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {reason()}
      </Text>
      <If when={openPlan()?.kind === "plan"} else={
      <If
        when={splitAvailable()}
        else={
          <Button
            label={props.file.large ? tr("files.editAnyway") : tr("doc.editAsSource")}
            accessibilityLabel="file-preview-edit"
            variant="ghost"
            size="xs"
            leadingIcon="edit"
            onPress={() => enterMarkdownSource(props.file.path)}
          />
        }
      >
        <Button
          label={tr("doc.splitToEdit")}
          accessibilityLabel="file-preview-edit"
          variant="ghost"
          size="xs"
          leadingIcon="panel-right"
          onPress={() => enterMarkdownSplit(props.file.path)}
        />
      </If>}>
        <Button label={tr("doc.editVisually")} accessibilityLabel="file-edit" variant="ghost" size="xs"
          leadingIcon="edit" onPress={() => enterMarkdownVisual(props.file.path)} />
      </If>
    </View>
  );
}

function PreviewBody(props: { compact?: boolean; onDiffStats: (stats: DiffStats) => void }) {
  const contextPosition = signal<Point | null>(null);
  const editorMenuItems = (): DropdownMenuItem[] => [
    { id: "copy", label: tr("common.copy"), icon: "copy", disabled: !hasCodeSelection(),
      onSelect: () => editorRef()?.run("copy") },
    ...(editingContent() !== null ? [
      { id: "cut", label: tr("files.cutSelection"), icon: "scissors" as const, disabled: !hasCodeSelection(),
        onSelect: () => editorRef()?.run("cut") },
      { id: "paste", label: tr("common.paste"), icon: "clipboard-paste" as const,
        onSelect: () => editorRef()?.run("paste") },
    ] : []),
    { id: "select-all", label: tr("files.selectAll"), icon: "scan-text", accessibilityLabel: "file-editor-select-all",
      onSelect: () => editorRef()?.run("selectAll") },
    ...(hasCodeSelection() ? [{ id: "add-to-chat", label: tr("files.addToChat"), icon: "message-circle" as const,
      accessibilityLabel: "file-menu-add-selection-to-chat", onSelect: addSelectedCodeToChat }] : []),
  ];
  effect(() => {
    editorDocumentKey();
    editorSelection.set(null);
    editorCursor.set(null);
    contextPosition.set(null);
  });
  cleanup(() => {
    editorSelection.set(null);
    editorFocused.set(false);
    codeEditorFocused.set(false);
  });
  function SourceEditorPane(props: { file: OpenFile; compact?: boolean; showNotice?: boolean }) {
    const renderSource = () =>   <View style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden" }}>
    <If when={props.file.kind === "code" && extensionOf(props.file.path) === "tex"}>
      <LatexSourceTools source={editingContent() ?? props.file.content} editor={editorRef()}
        focused={editorFocused() && !latexPreviewOnly()} editable={editingContent() !== null && !latexPreviewOnly()}
        afterMenu={afterEditorOverlayCloses} />
    </If>
    <If when={props.showNotice ? markdownBlock() : null}>
      {block => <VisualEditNotice block={block()} />}
    </If>
    <If when={findOpen()}>
      <EditorFindBar />
    </If>
    <Editor
      ref={ref => {
        editorSelection.set(null);
        editorRef.set(ref);
        if (!ref) {
          editorFocused.set(false);
          codeEditorFocused.set(false);
        }
      }}
      onFocus={() => {
        editorFocused.set(true);
        codeEditorFocused.set(true);
      }}
      onBlur={() => {
        editorFocused.set(false);
        codeEditorFocused.set(false);
      }}
      value={editingContent() ?? props.file.content}
      language={sourceEditorLanguage()}
      tabSize={sourceEditorIndentation()?.tabSize ?? null}
      hardTabs={sourceEditorIndentation()?.hardTabs ?? null}
      readOnly={editingContent() === null}
      lineNumbers={activeFileEditorConfig()?.lineNumbers ?? true}
      folding={true}
      indentGuides={true}
      activeLine={editingContent() !== null && (activeFileEditorConfig()?.activeLine ?? true)}
      highlighting={!props.file.large}
      fontFamily={activeFileEditorConfig()?.fontFamily ?? fontMono()}
      fontSize={sourceFontSize()}
      lineHeight={Math.round(sourceFontSize() * (activeFileEditorConfig()?.lineHeightRatio ?? 1.55))}
      softWrap={activeFileEditorConfig()?.softWrap ?? (props.file.kind !== "code")}
      showWhitespaces={activeFileEditorConfig()?.showWhitespaces ?? false}
      scrollBeyondLastLine={activeFileEditorConfig()?.scrollBeyondLastLine ?? false}
      styles={createEditorStyles()}
      search={
        findOpen() && findQuery()
          ? {
              query: findQuery(),
              caseSensitive: findCase(),
              wholeWord: findWord(),
              regex: findRegex(),
            }
          : null
      }
      accessibilityLabel="file-editor"
      style={{ flex: 1, minHeight: 0, minWidth: 0 }}
      onChange={event => {
        if (editingContent() !== null) setEditingContent(event.value);
      }}
      onSelectionChange={event => {
        const primary = event.selections[event.selections.length - 1];
        const selected = primary && (primary.anchor.line !== primary.head.line || primary.anchor.column !== primary.head.column);
        editorSelection.set(selected ? { key: editorSelectionKey(props.file.path), range: primary } : null);
        if (!primary) return;
        const sameLine = primary.anchor.line === primary.head.line;
        editorCursor.set({
          line: primary.head.line + 1,
          column: primary.head.column + 1,
          selectedLines: sameLine ? 0 : Math.abs(primary.head.line - primary.anchor.line) + 1,
        });
      }}
      onContextMenu={event => contextPosition.set({ x: event.x, y: event.y })}
      onSearchChange={event => findResult.set(event.result)}
    />
    <ContextMenuOverlay open={contextPosition() !== null}
      position={contextPosition() ?? { x: 0, y: 0 }} items={editorMenuItems()}
      onClose={() => contextPosition.set(null)} />
  </View>;
    return <If when={props.file.kind === "code" && extensionOf(props.file.path) === "tex"} else={renderSource()}>
      <Each of={[editorDocumentKey()]} key={key => key}>{() =>
        <LatexDocumentLayout path={props.file.path} renderSource={renderSource} onHideSource={() => editorRef()?.blur()} />
      }</Each>
    </If>;
  }

  const renderMarkdown = (markdown: string, path: string, overview = false) => (
    <MarkdownPreview accessibilityLabel={overview ? "plan-overview" : "file-markdown-preview"}
      markdown={markdown} compact={props.compact}
      documentPath={path}
      onOpenWorkspacePath={target => void revealPath(target)}
      onLinkPress={event => openMarkdownLink(event.url, path)} />
  );
  return (
    <If
      when={openFile()}
      else={
        <View
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            padding: props.compact ? 16 : 32,
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
          }}
        >
          <EmptyStateCard
            icon="file-code"
            title={tr("pane.files.choose")}
            accessibilityLabel={tr("files.selectToPreview")}
          />
        </View>
      }
    >
      {file => (
        <View
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            overflow: "hidden",
            flexDirection: "column",
            backgroundColor: palette().canvas,
          }}
        >
          <If when={file().kind === "diff"}>
            <If
              when={/\S/.test(file().content)}
              else={
                <View
                  style={{
                    flex: 1,
                    minHeight: 0,
                    minWidth: 0,
                    padding: props.compact ? space.lg : space.xxl,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <EmptyStateCard
                    icon="git-branch"
                    title={tr("files.noDiffOutput")}
                    subtitle={
                      file().note ? localizeHostError(file().note!) : tr("files.noDiffAgainstHead")
                    }
                  />
                </View>
              }
            >
              <View style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden" }}>
                <If when={file().note ?? ""}>
                  {note => (
                    <Text
                      style={{
                        ...textStyle("caption", { color: palette().textMuted }),
                        paddingHorizontal: space.md,
                        paddingVertical: space.sm,
                        borderBottomWidth: 1,
                        borderColor: palette().borderSubtle,
                      }}
                    >
                      {localizeHostError(note())}
                    </Text>
                  )}
                </If>
                <DiffView
                  patch={file().content}
                  onStatsChange={({ stats }) => props.onDiffStats(stats)}
                  language="text"
                  layout={props.compact ? "unified" : fileDiffLayout()}
                  indicators="bars"
                  inline="wordAlt"
                  lineNumbers={true}
                  fontFamily={fontMono()}
                  fontSize={textSize(12)}
                  lineHeight={textLineHeight(12, 1.55)}
                  contentInset={{ top: space.xs, bottom: space.xs }}
                  styles={createDiffViewStyles()}
                  style={{ flex: 1, minHeight: 0, minWidth: 0 }}
                />
              </View>
            </If>
          </If>
          <If when={markdownMode() === "preview"}>
            <ReadOnlyPreviewBar file={file()} compact={props.compact} />
            <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }}>
              <View style={{ padding: props.compact ? space.lg : space.x3l, alignItems: "center" }}>
                <View style={{ width: "100%", maxWidth: layout.conversationWidth }}>
                  <If when={openPlan()} else={renderMarkdown(editingContent() ?? file().content, file().path)}>
                    {plan => <Each of={[file().path]} key={path => path}>
                      {path => <PlanDocument plan={plan()} fileName={file().name}
                        disabled={fileSaving() || Boolean(changedOnDisk()[path()])}
                        buildStatus={currentPlanBuild(path())} buildBlocked={planBuildBlocked(path())}
                        onBuild={() => void buildOpenPlan(path())}
                        onChange={markdown => {
                          if (openFile()?.path !== path()) return;
                          beginEditFile();
                          setEditingContent(markdown);
                        }}
                        renderMarkdown={(markdown, overview) => renderMarkdown(markdown, path(), overview)} />}
                    </Each>}
                  </If>
                </View>
              </View>
            </Scroll>
          </If>
          <If when={markdownMode() === "visual"}>
            <MarkdownDocumentEditor
              documentKey={file().path}
              documentPath={file().path}
              documentName={file().name}
              text={openPlan()?.body ?? editingContent() ?? file().content}
              revealLine={activeRevealLine()}
              onRevealLine={(target, revealed) => {
                if (activeRevealLine() !== target) return;
                if (revealed) pendingRevealLine.set(null);
                else selectMarkdownMode("source");
              }}
              onChange={markdown => {
                const plan = openPlan();
                setEditingContent(plan?.kind === "plan" ? plan.withBody(markdown) : markdown);
              }}
              accessibilityLabel="file-editor"
              placeholder={tr("doc.placeholder")}
              compact={props.compact}
              maxWidth={layout.conversationWidth}
              imageWorkspace={fileImageWorkspace()}
              ai={{ documentKey: editorDocumentKey(), target: deviceContext() || null }}
              onLinkPress={url => openMarkdownLink(url, file().path)}
              onSave={() => {
                if (hasUnsavedEdit()) void saveEditedFile();
                void saveOpenPdfReviews();
              }}
            />
          </If>
          <If when={markdownMode() === "split"}>
            <View style={{ flex: 1, minHeight: 0, minWidth: 0, flexDirection: "row", overflow: "hidden" }}>
              <View style={{ flex: markdownSplitRatio(), minWidth: 240, minHeight: 0, overflow: "hidden", flexDirection: "column" }}>
                <SourceEditorPane file={file()} compact={props.compact} />
              </View>
              <SplitHandle
                accessibilityLabel="Resize markdown split"
                onReset={() => markdownSplitRatio.set(0.5)}
                onDelta={dx => {
                  const width = Math.max(480, previewPaneWidth());
                  markdownSplitRatio.update(r => Math.max(0.28, Math.min(0.72, r + dx / width)));
                }}
              />
              <View style={{ flex: 1 - markdownSplitRatio(), minWidth: 240, minHeight: 0, overflow: "hidden", flexDirection: "column" }}>
                <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }}>
                  <View style={{ padding: space.xl, alignItems: "center" }}>
                    <View style={{ width: "100%", maxWidth: layout.conversationWidth }}>
                      <MarkdownPreview
                        accessibilityLabel="file-markdown-preview"
                        markdown={editingContent() ?? file().content}
                        documentPath={file().path}
                        compact={true}
                        onOpenWorkspacePath={target => void revealPath(target)}
                        onLinkPress={event => openMarkdownLink(event.url, file().path)}
                      />
                    </View>
                  </View>
                </Scroll>
              </View>
            </View>
          </If>
          <If when={htmlPreviewing()}>
            <If
              when={htmlGatewayAvailable()}
              else={
                <WebView
                  accessibilityLabel="file-html-view"
                  html={editingContent() ?? file().content}
                  javaScriptEnabled={false}
                  incognito={true}
                  style={{
                    flex: 1,
                    minHeight: 0,
                    minWidth: 0,
                    backgroundColor: palette().canvas,
                    pointerEvents: splitDragging() ? "none" : "auto",
                  }}
                  onError={() => setHtmlPreview(file().path, false)}
                />
              }
            >
              <If when={hasUnsavedEdit()}>
                <Text
                  style={{
                    ...textStyle("caption", { color: palette().textMuted }),
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm,
                    borderBottomWidth: 1,
                    borderColor: palette().borderSubtle,
                  }}
                >
                  {tr("files.htmlPreviewSavedVersion")}
                </Text>
              </If>
              <If
                when={htmlGateway()}
                else={
                  <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xxl }}>
                    <If when={htmlGatewayError()} else={<Spinner size={16} />}>
                      {error => (
                        <EmptyStateCard
                          icon="file"
                          title={file().name}
                          subtitle={localizeHostError(error())}
                        />
                      )}
                    </If>
                  </View>
                }
              >
                {session => (
                  <WebView
                    ref={ref => {
                      htmlWebView = ref;
                    }}
                    accessibilityLabel="file-html-view"
                    src={session().url}
                    javaScriptEnabled={true}
                    incognito={true}
                    style={{
                      flex: 1,
                      minHeight: 0,
                      minWidth: 0,
                      backgroundColor: palette().canvas,
                      pointerEvents: splitDragging() ? "none" : "auto",
                    }}
                    onError={event => htmlGatewayError.set(event.message)}
                  />
                )}
              </If>
            </If>
          </If>
          <If when={file().kind === "pdf"}>
            <If
              when={file().content}
              else={
                <View
                  style={{
                    flex: 1,
                    minHeight: 0,
                    minWidth: 0,
                    padding: props.compact ? space.lg : space.x3l,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <EmptyStateCard
                    icon="file-text"
                    title={file().name}
                    subtitle={pdfPreviewSupported() ? tr("doc.pdfUnavailable") : tr("doc.pdfElsewhere")}
                  />
                </View>
              }
            >
              {encoded => rendererAssets()?.pdfScript
                ? <Each of={[`${editorDocumentKey()}::${file().previewRevision ?? 0}`]} key={key => key}>{() =>
                  <PdfReviewWorkspace path={file().path} name={file().name} base64={encoded()} blockInput={splitDragging()} />
                }</Each>
                : <WebView
                  accessibilityLabel="file-pdf-view"
                  html={pdfDocumentHtml(encoded(), palette().canvas)}
                  javaScriptEnabled={false}
                  incognito={true}
                  style={{ flex: 1, minHeight: 0, minWidth: 0, backgroundColor: palette().canvas, pointerEvents: splitDragging() ? "none" : "auto" }}
                  onError={() =>
                    openFile.update(current =>
                      current && current.path === file().path ? { ...current, content: "" } : current,
                    )
                  }
                />}
            </If>
          </If>
          <If
            when={
              (file().kind === "code" && !htmlPreviewing()) ||
              markdownMode() === "source" ||
              (file().kind === "text" && !tablePreviewing())
            }
          >
            <SourceEditorPane file={file()} compact={props.compact} showNotice={markdownMode() === "source"} />
          </If>
          <If when={file().kind === "image"}>
            <View
              style={{
                flex: 1,
                minHeight: 0,
                minWidth: 0,
              }}
            >
              <Each of={[editorDocumentKey()]} key={key => key}>
                {() => {
                  const view = createImageViewState();
                  return <ImageViewerSurface
                  src={() => file().content}
                  imageAccessibilityLabel={() => file().name}
                  fileName={file().name}
                  view={view}
                  padding={props.compact ? space.md : space.xl}
                  onError={message =>
                    pushToast(
                      tr("files.cannotShowImage", {
                        name: file().name,
                        error: localizeHostError(message),
                      }), "error",
                    )
                  }
                  />;
                }}
              </Each>
            </View>
          </If>
          <If when={file().kind === "video" || file().kind === "audio"}>
            <Each of={[`${editorDocumentKey()}::${file().previewRevision}`]} key={key => key}>{() => {
              const failure = signal<"failed" | "unsupported" | null>(null);
              const unsupportedKey = platform.os === "windows" ? "files.mediaUnsupportedWindows" :
                platform.os === "linux" ? "files.mediaUnsupportedLinux" : "files.mediaUnsupported";
              return <View style={{ flex: 1, minHeight: 0, minWidth: 0, justifyContent: "center", padding: props.compact ? space.md : space.xl }}>
                <If when={!failure()} else={
                  <EmptyStateCard icon={file().kind === "audio" ? "waveform" : "play"} title={file().name}
                    subtitle={failure() === "unsupported" ? tr(unsupportedKey) :
                      tr(file().kind === "audio" ? "doc.audioUnavailable" : "doc.videoUnavailable", { name: file().name })} />
                }>
                  <FileMediaPlayer kind={file().kind === "audio" ? "audio" : "video"} path={file().path}
                    src={file().content} blockInput={splitDragging()} onError={reason => failure.set(reason ?? "failed")} />
                </If>
              </View>;
            }}</Each>
          </If>
          <If when={file().kind === "document"}>
            <View style={{ flex: 1, minHeight: 0, minWidth: 0, flexDirection: "column" }}>
              <If when={file().note ?? ""}>
                {note => (
                  <Text
                    style={{
                      ...textStyle("caption", { color: palette().textMuted }),
                      paddingHorizontal: space.md,
                      paddingVertical: space.sm,
                      borderBottomWidth: 1,
                      borderColor: palette().borderSubtle,
                    }}
                  >
                    {note()}
                  </Text>
                )}
              </If>
              <If
                when={file().content.trim()}
                else={
                  <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xxl }}>
                    <EmptyStateCard icon="file" title={file().name} subtitle={tr("files.documentPreviewEmpty")} />
                  </View>
                }
              >
                {/* Word, slides and sheets, converted to Markdown by the device that owns the workspace. */}
                <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }}>
                  <View style={{ padding: props.compact ? space.md : space.xl, alignItems: "center" }}>
                    <View style={{ width: "100%", maxWidth: layout.conversationWidth }}>
                      <MarkdownPreview
                        accessibilityLabel="file-document-preview"
                        markdown={file().content}
                        documentPath={file().path}
                        compact={props.compact}
                        onOpenWorkspacePath={target => void revealPath(target)}
                        onLinkPress={event => openMarkdownLink(event.url, file().path)}
                      />
                    </View>
                  </View>
                </Scroll>
              </If>
            </View>
          </If>
          <If when={tablePreviewing()}>
            <SavedTablePreview file={file()} />
          </If>
          <If when={file().kind === "archive"}>
            <View style={{ flex: 1, minHeight: 0, padding: space.md, gap: space.sm }}>
              <If when={file().note}>{note => <Text style={textStyle("caption")}>{note()}</Text>}</If>
              <If when={file().archiveEntries?.length} else={<If when={!file().note}><Text>{tr("files.archiveEmpty")}</Text></If>}>
                <List<string> wheelLineHeight={desktopWheelLineHeight()} each={file().archiveEntries ?? []} estimatedItemSize={32} smoothWheel
                  accessibilityLabel="file-archive-entries" style={{ flex: 1 }}>
                  {name => <Text style={{ ...textStyle("body"), fontFamily: fontMono(), paddingVertical: space.xs }}>{name()}</Text>}
                </List>
              </If>
            </View>
          </If>
          <If when={file().kind === "binary" && !tablePreviewing()}>
            <View
              style={{
                flex: 1,
                minHeight: 0,
                minWidth: 0,
                padding: props.compact ? space.lg : space.xxl,
                alignItems: "center",
                justifyContent: "center",
                gap: space.md,
              }}
            >
              <EmptyStateCard
                icon="file"
                title={file().name}
                subtitle={file().note ? localizeHostError(file().note!) : tr("files.binaryNoPreview")}
              />
              <If when={!revealInExplorerDisabled()}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
                  <Button
                    label={tr("files.revealInFinder")}
                    accessibilityLabel="file-reveal-in-manager"
                    variant="ghost"
                    size="sm"
                    leadingIcon="folder"
                    onPress={() => void revealInSystemExplorer(file().path)}
                  />
                  <Button
                    label={tr("files.openInDefaultApp")}
                    accessibilityLabel="file-open-external"
                    variant="ghost"
                    size="sm"
                    leadingIcon="external-link"
                    onPress={() => void openInDefaultApp(file().path)}
                  />
                </View>
              </If>
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

function SavedTablePreview(props: { file: OpenFile }) {
  const reply = signal<TablePreview | null>(null);
  const error = signal("");
  let revision = 0;
  cleanup(() => { revision++; });
  effect(() => {
    const file = props.file;
    const workspaceId = activeWorkspaceId();
    const target = deviceContext();
    const request = ++revision;
    reply.set(null);
    error.set("");
    if (!workspaceId) return;
    // Refresh when a save or watch replaces the disk snapshot. Keystrokes live in editingContent.
    void readTablePreview(workspaceId, file.path, target).then(result => {
      if (request === revision) reply.set(result);
    }).catch(reason => {
      if (request === revision) error.set(localizeHostError(reason instanceof Error ? reason.message : String(reason)));
    });
  });
  return <View style={{ flex: 1, minHeight: 0 }}>
    <If when={hasUnsavedEdit()}><Text style={textStyle("caption")}>{tr("files.htmlPreviewSavedVersion")}</Text></If>
    <If when={error()}>{message => <Text style={textStyle("body")}>{message()}</Text>}</If>
    <If when={reply()} else={<If when={!error()}><Spinner size={16} /></If>}>
      {result => <>
        <If when={result().truncated}><Text style={textStyle("caption")}>{tr("files.tableTruncated")}</Text></If>
        <If when={result().columnCount > 0} else={
          <Text>{tr(result().truncated ? "files.tableRowTooLarge" : "files.documentPreviewEmpty")}</Text>
        }>
          <DesignSystemProvider appearance={componentAppearance()}>
          <DataGrid accessibilityLabel="file-table-grid" style={{ flex: 1, minHeight: 0 }}
            columns={Array.from({ length: result().columnCount }, (_, index) => ({
              key: String(index), title: formatCount(index + 1), resizable: true,
            }))}
            data={result().rows} cellSelectable cellRangeSelectable />
          </DesignSystemProvider>
        </If>
      </>}
    </If>
  </View>;
}

/**
 * Preview | (Split) | Source for Markdown, Preview | Source for HTML.
 * In the header on a wide pane; in the path strip under it on a narrow one, so Save keeps its room.
 */
function DocumentModeTabs(props: { narrow?: boolean }) {
  return (
    <If when={openFile()}>
      {file => (
        <>
          <If when={file().kind === "markdown"}>
            <View style={{ flexDirection: "row", gap: space.xs, alignItems: "center" }}>
              <SegmentedTabs
                size="sm"
                options={[
                  { value: "preview", label: tr("files.preview"), accessibilityLabel: "file-preview" },
                  ...(canSplitMarkdown(Boolean(props.narrow))
                    ? [{ value: "split", label: tr("doc.split"), accessibilityLabel: "file-split" }]
                    : []),
                  {
                    value: "source",
                    label: file().large && editingContent() === null ? tr("files.editAnyway") : tr("doc.source"),
                    accessibilityLabel: "file-source",
                  },
                ]}
                value={markdownMode() === "split" ? "split" : markdownMode() === "source" ? "source" : "preview"}
                onChange={value => {
                  if (value === "split") enterMarkdownSplit(file().path);
                  else if (value === "source") enterMarkdownSource(file().path);
                  else setMarkdownTab(file().path, "preview");
                }}
              />
              <IconButton icon="copy" size="sm" tooltip={tr("doc.copyMarkdown")}
                accessibilityLabel="file-copy-markdown"
                onPress={() => void copyDocumentMarkdown(editingContent() ?? file().content)} />
            </View>
          </If>
          <If when={(file().kind === "text" || file().kind === "binary") && isTableFile(file().path)}>
            <SegmentedTabs size="sm" value={tablePreviewing() ? "preview" : "source"}
              options={[
                { value: "preview", label: tr("files.preview"), accessibilityLabel: "file-table-preview" },
                { value: "source", label: tr("doc.source"), accessibilityLabel: "file-table-source" },
              ]}
              onChange={value => setActiveFileEditorOptions({ tablePreview: value === "preview" })} />
          </If>
          <If when={file().kind === "code" && isHtmlFile(file().path) && documentWebViewsAvailable() === true}>
            <SegmentedTabs
              size="sm"
              options={[
                { value: "preview", label: tr("files.preview"), accessibilityLabel: "file-html-preview" },
                { value: "source", label: tr("doc.source"), accessibilityLabel: "file-html-source" },
              ]}
              value={htmlPreviewing() ? "preview" : "source"}
              onChange={value => setHtmlPreview(file().path, value === "preview")}
            />
          </If>
        </>
      )}
    </If>
  );
}

function Preview(props: { compact?: boolean; stacked?: boolean; onBack?: () => void }) {
  const openFileDiffStats = signal<DiffStats | null>(null);
  const docMenuOpen = signal(false);
  const docMenuAnchor = signal<ViewRef | null>(null);
  const previewMenuOpen = signal(false);
  const previewMenuAnchor = signal<ViewRef | null>(null);
  let lastDocMenuPath: string | null = null;
  // One gateway session for the HTML page on show; released when it goes.
  effect(() => {
    const path = htmlPreviewing() && htmlGatewayAvailable() ? openFile()?.path ?? null : null;
    deviceContext();
    activeWorkspaceId();
    untracked(() => {
      if (path) void openHtmlGateway(path);
      else closeHtmlGateway();
    });
  });
  // A save (or a change on disk) shows in the page: it is served from disk.
  let servedContent: string | null = null;
  effect(() => {
    const session = htmlGateway();
    const content = openFile()?.content ?? null;
    untracked(() => {
      if (session && servedContent !== null && content !== servedContent) {
        try {
          htmlWebView?.reload();
        } catch {
          // The web view may be gone with the page.
        }
      }
      servedContent = session ? content : null;
    });
  });
  cleanup(() => closeHtmlGateway());
  effect(() => {
    const path = openFile()?.path ?? null;
    untracked(() => {
      if (path === lastDocMenuPath) return;
      lastDocMenuPath = path;
      docMenuOpen.set(false);
      previewMenuOpen.set(false);
    });
  });

  const previewFileMenuItems = (): DropdownMenuItem[] => {
    const file = openFile();
    if (!file) return [];
    const items: DropdownMenuItem[] = [];
    if (hasSourceEditor() && !latexPreviewOnly()) {
      items.push({
        id: "preview-find",
        label: tr("files.findPlaceholder"),
        icon: "search",
        accessibilityLabel: "file-preview-find",
        onSelect: () => { openFind(); },
      });
    }
    items.push({
      id: "preview-add-to-chat",
      label: tr("files.addToChat"),
      icon: "at",
      onSelect: () => addPathToChat(file.path, false),
    });
    const downloadMode = fileDownloadMode();
    if (downloadMode !== null) {
      items.push({
        id: "preview-download",
        label: tr(downloadMode === "share" ? "files.share" : "files.download"),
        icon: downloadMode === "share" ? "upload" : "download",
        onSelect: () => void downloadWorkspaceFile(file.path),
      });
    }
    if (items.length > 0) items.push({ id: "preview-sep", label: "", separator: true });
    items.push(...tabMenuItems(file.path));
    return items;
  };

  // Width-driven: stacked (< 600px) uses single-pane back+tabs; wide uses side-by-side explorer | preview.
  const narrow = () => Boolean(props.stacked);
  return (
    <View
      onLayout={event => {
        const nextW = Math.round(event.bounds.size.width);
        if (nextW > 0 && nextW !== untracked(() => previewPaneWidth())) previewPaneWidth.set(nextW);
      }}
      style={{
        flex: 1,
        flexShrink: 1,
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        flexDirection: "column",
        backgroundColor: palette().canvas,
      }}
    >
      <View
        style={{
          ...toolBarStyle(),
          alignItems: "stretch",
          paddingLeft: props.stacked ? 0 : space.xs,
          gap: 0,
        }}
      >
        <If
          when={Boolean(props.stacked)}
          else={
            <View
              style={{
                paddingRight: space.xs,
                justifyContent: "center",
                alignItems: "center",
                flexShrink: 0,
              }}
            >
              <IconButton
                icon="panel-left"
                size="xs"
                active={explorerOpen()}
                tooltip={tr("files.toggleExplorer")}
                accessibilityLabel="explorer-toggle"
                onPress={() => explorerOpen.set(!explorerOpen())}
              />
            </View>
          }
        >
          <StackBackButton
            label={tr("files.explorer")}
            accessibilityLabel="files-stack-back"
            flush={true}
            onPress={() => props.onBack?.()}
          />
        </If>
        <OpenFileTabStrip compact={narrow()} />
        <If when={openFile()}>
          {file => (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingLeft: space.xs, flexShrink: 0 }}>
                <If when={!narrow() && hasSourceEditor() && !latexPreviewOnly()}>
                  <IconButton
                    icon="search"
                    size="sm"
                    active={findOpen()}
                    tooltip={tr("files.findPlaceholder")}
                    accessibilityLabel="file-find-open"
                    onPress={openFind}
                  />
                </If>
                <If when={!narrow() && file().kind === "diff"}>
                  <IconButton
                    icon={fileDiffLayout() === "split" ? "list" : "panel-right"}
                    size="sm"
                    active={fileDiffLayout() === "split"}
                    tooltip={
                      fileDiffLayout() === "split" ? tr("files.diffUnified") : tr("files.diffSplit")
                    }
                    accessibilityLabel="file-diff-layout"
                    onPress={() =>
                      fileDiffLayout.set(fileDiffLayout() === "split" ? "unified" : "split")
                    }
                  />
                </If>
                <If when={file().kind === "diff"}>
                  <Button
                    label={tr("files.openFile")}
                    accessibilityLabel="file-view-source"
                    variant="ghost"
                    size="xs"
                    onPress={() => void openFileAt(file().path)}
                  />
                </If>
                <If when={isEditableKind(file().kind) && !hasUnsavedEdit()}>
                  <If when={Boolean(gitChanges()[file().path])}>
                    <Button
                      label={tr("files.viewDiff")}
                      accessibilityLabel="file-view-diff"
                      variant="ghost"
                      size="xs"
                      onPress={() => void openDiffReview(file().path)}
                    />
                  </If>
                  <If when={editingContent() === null && file().kind !== "markdown"}>
                    <Button
                      label={file().large ? tr("files.editAnyway") : tr("files.editFile")}
                      accessibilityLabel="file-edit"
                      variant="ghost"
                      size="xs"
                      leadingIcon="edit"
                      onPress={() => beginEditFile()}
                    />
                  </If>
                </If>
                <If when={!narrow()}>
                  <DocumentModeTabs narrow={false} />
                </If>
                <If when={narrow() && file().kind !== "markdown"}>
                  <View ref={el => previewMenuAnchor.set(el)} style={{ flexShrink: 0 }}>
                    <IconButton
                      icon="more"
                      size="sm"
                      active={previewMenuOpen()}
                      tooltip={compactLayout() ? undefined : tr("files.fileActions")}
                      accessibilityLabel="file-preview-menu"
                      onPress={() => previewMenuOpen.set(!previewMenuOpen())}
                    />
                  </View>
                  <DropdownMenu
                    open={previewMenuOpen()}
                    anchor={previewMenuAnchor()}
                    align="end"
                    items={previewFileMenuItems()}
                    onClose={() => previewMenuOpen.set(false)}
                  />
                </If>
                <If when={file().kind === "markdown"}>
                  <If when={docMenuItems(narrow()).length > 0}>
                    <View ref={el => docMenuAnchor.set(el)} style={{ flexShrink: 0 }}>
                      <IconButton
                        icon="more"
                        size="sm"
                        active={docMenuOpen()}
                        tooltip={tr("doc.moreActions")}
                        accessibilityLabel="file-doc-menu"
                        onPress={() => docMenuOpen.set(!docMenuOpen())}
                      />
                    </View>
                    <DropdownMenu
                      open={docMenuOpen()}
                      anchor={docMenuAnchor()}
                      align="end"
                      items={docMenuItems(narrow())}
                      onClose={() => docMenuOpen.set(false)}
                    />
                  </If>
                </If>
                <If when={file().kind === "document" && !revealInExplorerDisabled()}>
                  <Button
                    label={tr("files.openInDefaultApp")}
                    accessibilityLabel="file-open-external-header"
                    variant="ghost"
                    size="xs"
                    leadingIcon="external-link"
                    onPress={() => void openInDefaultApp(file().path)}
                  />
                </If>
                <If when={file().kind === "code" && isHtmlFile(file().path) && canOpenInSystemBrowser()}>
                  <Button
                    label={tr("doc.openInBrowser")}
                    accessibilityLabel="file-open-in-browser"
                    variant="ghost"
                    size="xs"
                    leadingIcon="external-link"
                    onPress={() => void openHtmlInSystemBrowser(file().path)}
                  />
                </If>
                <If when={isEditableKind(file().kind) && hasUnsavedEdit()}>
                  <If
                    when={narrow()}
                    else={
                      <Button
                        label={tr("files.discardEdit")}
                        accessibilityLabel="file-discard"
                        variant="ghost"
                        size="xs"
                        disabled={fileSaving()}
                        onPress={() => cancelEditFile()}
                      />
                    }
                  >
                    <IconButton
                      icon="undo"
                      size="sm"
                      tooltip={tr("files.discardEdit")}
                      accessibilityLabel="file-discard"
                      disabled={fileSaving()}
                      onPress={() => cancelEditFile()}
                    />
                  </If>
                  <Button
                    label={fileSaving() ? tr("common.saving") : tr("files.saveFile")}
                    accessibilityLabel="file-save"
                    variant="primary"
                    size="xs"
                    loading={fileSaving()}
                    tooltip={tr("files.saveShortcut", { keys: keymap.label("mod+s") })}
                    onPress={() => void saveEditedFile()}
                  />
                </If>
              </View>
            )}
          </If>
      </View>

      {/* Slim breadcrumb + edit-state + language strip (shown only when a file is open) */}
      <If when={openFile()}>
        {file => (
          <View
            style={{
              minHeight: 28,
              paddingHorizontal: narrow() ? space.md : space.lg,
              paddingVertical: space.xs,
              flexDirection: "row",
              flexWrap: narrow() ? "wrap" : "nowrap",
              alignItems: "center",
              gap: space.sm,
              borderBottomWidth: 1,
              borderColor: palette().borderSubtle,
              backgroundColor: palette().canvas,
              ...paintTransition(MOTION_DURATION.fast),
            }}
          >
            <Each of={[editorDocumentKey()]} key={key => key}>
              {() => <FileBreadcrumbs path={file().path} root={activeWorkspaceRoot()} remote={isRemoteWorkspace()}
                workspaceId={activeWorkspaceId()} onOpen={path => void openFileAt(path)} />}
            </Each>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
              <If when={hasUnsavedEdit()}>
                <Text
                  style={{
                    ...textStyle("caption", { color: palette().warning }),
                    fontWeight: uiFontWeight("600"),
                    flexShrink: 0,
                  }}
                >
                  {tr("files.unsavedChanges")}
                </Text>
              </If>
              <If when={file().kind === "diff" && /\S/.test(file().content) ? openFileDiffStats() : null}>
                {stats => (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
                    <Text style={textStyle("mono", { color: palette().textMuted, tabular: true })}>
                      {`+${formatCount(stats().added)}`}
                    </Text>
                    <Text style={textStyle("mono", { color: palette().textMuted, tabular: true })}>
                      {`-${formatCount(stats().deleted)}`}
                    </Text>
                  </View>
                )}
              </If>
              <If when={gitChanges()[file().path]?.letter ?? ""}>
                {letter => (
                  <Text
                    style={{
                      ...textStyle("mono", { color: decorationColor(letter()) }),
                      fontWeight: "600",
                    }}
                  >
                    {letter()}
                  </Text>
                )}
              </If>
              <IconButton
                icon="copy"
                size="xs"
                iconSize={12}
                tooltip={tr("pane.files.copyPath")}
                accessibilityLabel="file-copy-path"
                onPress={() => void copyText(file().path)}
              />
              <If
                when={narrow() && (file().kind === "markdown" || isTableFile(file().path) || (file().kind === "code" && isHtmlFile(file().path)))}
                else={
                  <Text
                    style={{
                      ...textStyle("caption", { color: palette().textMuted }),
                      flexShrink: 0,
                    }}
                  >
                    {file().kind === "diff"
                      ? tr("files.diffTab")
                      : editorRef() ? editorLanguageLabel(sourceEditorLanguage())
                        : inferCodeLanguage(file().path) || file().language || file().kind}
                  </Text>
                }
              >
                <DocumentModeTabs narrow={true} />
              </If>
            </View>
          </View>
        )}
      </If>

      <FileAttentionNotices />
      <PreviewBody compact={narrow()} onDiffStats={openFileDiffStats.set} />
      <If when={openFile() && (isEditableKind(openFile()!.kind) || openFile()?.kind === "diff" || canReopenWithEncoding()) && !tablePreviewing() && !latexPreviewOnly() &&
        (!narrow() || editorRef() || canReopenWithEncoding())}>
        <EditorStatusBar compact={narrow()} />
      </If>
    </View>
  );
}

export function FilesScene(props: { compact?: boolean } = {}) {
  const sceneWidth = createSceneWidth();
  /** Stacked (narrow) layout: the preview is pushed over the explorer. */
  const filesStackDetail = signal(false);
  const backToExplorer = () => {
    // The stacked tree remounts on Back. Reveal an existing row without
    // fetching directories or disturbing a search in progress.
    const path = selectedPath();
    if (path && !searchQuery().trim() && dirChildren()[dirnameOf(path)]?.some(entry => entry.path === path)) {
      treeLocateRequest.set(path);
    }
    filesStackDetail.set(false);
  };
  let lastStackedPath: string | null = null;
  const scopeDevice = () => fleetDeviceById(deviceContext());
  const deviceOffline = () => deviceException(scopeDevice()?.state) === "offline";
  const deviceLabel = () => scopeDevice()?.name || tr("device.thisDevice");

  effect(() => {
    deviceContext();
    savedEditorSettings();
    void refreshFileEditorConfig();
  });

  // Drop per-file Markdown tab/override entries once their tabs close.
  effect(() => {
    const open = new Set(openFilePaths().map(markdownSourceKey));
    untracked(() => {
      markdownTabByPath.update(current => {
        const keys = Object.keys(current);
        if (keys.every(k => open.has(k))) return current;
        const next: Record<string, MarkdownTab> = {};
        for (const k of keys) if (open.has(k)) next[k] = current[k];
        return next;
      });
      markdownForceVisualPaths.update(current => {
        const keys = Object.keys(current);
        if (keys.every(k => open.has(k))) return current;
        const next: Record<string, true> = {};
        for (const k of keys) if (open.has(k)) next[k] = true;
        return next;
      });
    });
  });
  // Opening another file (a tree row, a tab, a search hit, a changed file, the
  // aux pane request) pushes the preview in the stacked layout.
  effect(() => {
    const path = openFile()?.path ?? null;
    untracked(() => {
      if (path && path !== lastStackedPath) filesStackDetail.set(true);
      lastStackedPath = path;
    });
  });
  // Stacked layout: "Locate in file tree" goes back from the preview to the tree.
  effect(() => {
    if (treeLocateRequest()) untracked(() => filesStackDetail.set(false));
  });
  effect(() => {
    deviceContext();
    activeWorkspaceId();
    const root = activeWorkspaceRoot();
    if (!root || dirChildren()[root]) return;
    void loadRoot();
  });

  effect(() => {
    const edit = pendingEdit();
    editValue.set(edit?.value ?? "");
  });

  // Live updates: the host watcher for this root, and the Git decorations the
  // host pushes while this scene is on screen.
  effect(() => {
    deviceContext();
    if (!activeWorkspace()) return;
    untracked(() => ensureWorkspaceWatch());
  });
  cleanup(holdFilesStatusWatch());

  bindShortcutById("file.save", () => {
    if (hasUnsavedEdit()) void saveEditedFile();
    void saveOpenPdfReviews();
    return true;
  });
  bindShortcutById("search.inView", () => {
    if (props.compact && !editorFocused() && !markdownVisualFocused()) return false;
    return openFind();
  });

  // Search starts at the rendered document, then reveals in the editor that
  // can address the hit (Markdown plan metadata lives in the original source).
  effect(() => {
    const target = pendingRevealLine();
    if (!target) return;
    const file = openFile();
    if (!activeRevealLine() || !file ||
        (file.kind !== "markdown" && file.kind !== "code" && file.kind !== "text")) {
      pendingRevealLine.set(null);
      return;
    }
    const mode = markdownMode();
    if (file.kind === "markdown") {
      if (mode !== "source" && isPlanDocument(file.path)) {
        untracked(() => selectMarkdownMode("source"));
        return;
      }
      if (mode === "preview") {
        untracked(() => selectMarkdownMode(
          file.large ? "source" : "visual",
        ));
        return;
      }
      if (mode === "visual") return;
    }
    if (tablePreviewing()) {
      untracked(() => setActiveFileEditorOptions({ tablePreview: false }));
      return;
    }
    if (htmlPreviewing()) {
      untracked(() => setHtmlPreview(file.path, false));
      return;
    }
    const latex = activeFileEditorOptions()?.latex;
    if (latex?.mode === "preview") {
      untracked(() => setActiveFileEditorOptions({ latex: { ...latex, mode: "split" } }));
      return;
    }
    const ref = editorRef();
    if (!ref) return;
    // The source widget may reuse a ref while its value changes between tabs.
    const frame = requestAnimationFrame(() => {
      if (activeRevealLine() !== target || editorRef() !== ref) return;
      const position = { line: Math.max(0, target.line - 1), column: 0 };
      ref.setSelections([{ anchor: position, head: position }]);
      ref.revealPosition(position, true);
      pendingRevealLine.set(null);
    });
    cleanup(() => cancelAnimationFrame(frame));
  });

  effect(() => {
    const requested = auxFileRequest();
    if (!requested) return;
    auxFileRequest.set(null);
    untracked(async () => {
      const { path, line } = requested;
      const key = editorSelectionKey(path);
      pendingRevealLine.set(null);
      if (openFile()?.path !== path || selectedPath() !== path) await openFileAt(path);
      if (line && key === editorDocumentKey() && selectedPath() === path) {
        pendingRevealLine.set({ key, line });
      }
    });
  });

  return (
    <View
      onLayout={sceneWidth.onLayout}
      style={{ flex: 1, minHeight: 0, minWidth: 0, flexDirection: "column", backgroundColor: palette().canvas }}
    >
      <If when={!props.compact}>
        <ToolPaneHeader />
      </If>
      <RemoteWorkspaceStatusBanner compact={props.compact} />
      <If when={deviceOffline()}>
        <FloatingNotice
          tone="warning"
          message={tr("pane.terminal.offline", { device: deviceLabel() })}
        />
      </If>
      {/* Width-driven: narrow (< 600px) stacks list -> detail; wide (>= 600px, incl. bottom dock) renders side-by-side. */}
      <If
        when={sceneWidth.stacked()}
        else={
          <View
            style={{
              flex: 1,
              minHeight: 0,
              minWidth: 0,
              flexDirection: "row",
              backgroundColor: palette().canvas,
            }}
          >
            <If when={explorerOpen()}>
              <FileTree
                compact={props.compact}
                width={props.compact ? Math.min(explorerWidth(), 240) : explorerWidth()}
                onOpenDetail={() => filesStackDetail.set(true)}
              />
            </If>
            <If when={explorerOpen()}>
              <SplitHandle
                accessibilityLabel="Resize explorer pane"
                onReset={() => explorerWidth.set(props.compact ? 236 : 260)}
                onDelta={dx =>
                  explorerWidth.update(w =>
                    Math.max(EXPLORER_MIN_WIDTH, Math.min(EXPLORER_MAX_WIDTH, w + dx)),
                  )
                }
              />
            </If>
            <Preview compact={props.compact} />
          </View>
        }
      >
        <View style={{ flex: 1, minHeight: 0, minWidth: 0, backgroundColor: palette().canvas }}>
          <If
            when={filesStackDetail() && Boolean(openFile())}
            else={
              <FileTree
                compact={props.compact}
                width={explorerWidth()}
                stacked={true}
                onOpenDetail={() => filesStackDetail.set(true)}
              />
            }
          >
            <Preview
              compact={props.compact}
              stacked={true}
              onBack={backToExplorer}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
