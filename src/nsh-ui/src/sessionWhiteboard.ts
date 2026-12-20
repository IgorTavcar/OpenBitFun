import { boardTurnMetadata } from "./attachmentStore";
import { rendererAssets } from "./documentRenderers";
import { batch, cleanup, effect, signal, untracked } from "nsh";
import { createWorkspaceDirectory, getDirectoryChildren, readFileContent } from "./api";
import { backendConnection, fleetActive, invokeCommand, listenEvent } from "./bridge";
import type { BackendConnection } from "./backendConnection";
import { contentHash } from "./fileStore";
import { isRemoteWorkspace, joinWorkspacePath } from "./shared/workspaceUtils";
import {
  activeSession,
  activeSessionDevice,
  activeSessionKey,
  activeWorkspace,
  activeWorkspaceKey,
  auxOwnerPane,
  auxPaneOpen,
  auxPaneTab,
  openInAuxPane,
  secondarySessionKey,
  secondarySessionId,
  secondarySessionDevice,
  secondaryWorkspaceId,
  focusedPane,
  focusPane,
  splitPaneOpen,
} from "./state";
import { secondarySessionTitle, secondaryWorkspaceRecord } from "./splitSessionStore";
import { captureSessionDraft } from "./composerDraftStore";
import { tr } from "./i18n";
import { formatCount } from "./format";

export interface BoardOwner {
  key: string;
  title: string;
  sessionId: string;
  workspaceId: string;
  root: string;
  remote: boolean;
  device: string;
  file: string;
  connection: BackendConnection;
}
export function sessionBoardOwner(): BoardOwner | null {
  return boardOwnerForPane(splitPaneOpen() && focusedPane() === 1 ? 1 : 0);
}

export const inspectorBoardOwner = signal<BoardOwner | null>(null);

/** Keep the open document when conversations move, lose focus, or close. */
export function bindWhiteboardInspector() {
  boardTurnMetadata.set(sessionBoardMessageMetadata);
  const stopReviews = listenEvent<{ sessionId?: string; session_id?: string }>("agentic://dialog-turn-completed", (event, meta) => {
    for (const index of paneReviewIndexes) {
      const owner = index()?.doc.owner;
      if (owner && owner.sessionId === (event.sessionId ?? event.session_id) && (!meta.origin || meta.origin === owner.device)) index.set(null);
    }
  });
  cleanup(() => {
    boardTurnMetadata.set(null);
    stopReviews();
    for (const index of paneReviewIndexes) index.set(null);
  });
  let lastPrimary: string | null = null, lastSecondary: string | null = null;
  let lastAuxOwner: 0 | 1 = auxOwnerPane();
  effect(() => {
    const primary = activeSessionKey(), secondary = secondarySessionKey();
    const ownerPane = auxOwnerPane();
    const previousPrimary = lastPrimary, previousSecondary = lastSecondary;
    const previousAuxOwner = lastAuxOwner;
    lastPrimary = primary;
    lastSecondary = secondary;
    lastAuxOwner = ownerPane;
    if (!auxPaneOpen() || auxPaneTab() !== "whiteboard") {
      inspectorBoardOwner.set(null);
      return;
    }
    const pinned = inspectorBoardOwner();
    if (!pinned || pinned.connection !== backendConnection() || (!primary && !secondary)) {
      inspectorBoardOwner.set(boardOwnerForPane(splitPaneOpen() && ownerPane === 1 ? 1 : 0) ?? sessionBoardOwner());
      return;
    }
    // An explicit AuxPane scope switch from the header switches the displayed board.
    if (splitPaneOpen() && ownerPane !== previousAuxOwner && primary === previousPrimary && secondary === previousSecondary) {
      const nextBoard = boardOwnerForPane(ownerPane);
      if (nextBoard) inspectorBoardOwner.set(nextBoard);
      return;
    }
    // A newly selected conversation replaces the board in its pane. Removing
    // a pane or promoting its neighbour introduces no new conversation.
    if (primary && primary !== previousPrimary && primary !== previousSecondary &&
        (!splitPaneOpen() || pinned.key === previousPrimary)) {
      inspectorBoardOwner.set(boardOwnerForPane(0));
    } else if (secondary && previousSecondary && secondary !== previousSecondary &&
               secondary !== previousPrimary && pinned.key === previousSecondary) {
      inspectorBoardOwner.set(boardOwnerForPane(1));
    }
  });
  cleanup(() => inspectorBoardOwner.set(null));
}

export function openSessionWhiteboard(owner = sessionBoardOwner()) {
  const pane: 0 | 1 | undefined = owner
    ? (splitPaneOpen() && owner.key === secondarySessionKey() ? 1 : 0)
    : undefined;
  batch(() => {
    inspectorBoardOwner.set(owner);
    openInAuxPane("whiteboard", undefined, pane);
  });
}
export function boardOwnerForPane(pane: 0 | 1): BoardOwner | null {
  const secondary = pane === 1;
  const sessionId = secondary ? secondarySessionId() : activeSession()?.sessionId;
  const workspace = secondary ? secondaryWorkspaceRecord() : activeWorkspace();
  const key = secondary ? secondarySessionKey() : activeSessionKey();
  const workspaceId = secondary
    ? secondaryWorkspaceId()
    : activeSession()?.workspaceId || (activeSession() && activeWorkspaceKey()?.workspaceId);
  if (!key || !sessionId || !workspace?.rootPath || workspace.id !== workspaceId) return null;
  const device = secondary
    ? secondarySessionDevice()
    : activeSessionDevice() || activeWorkspaceKey()?.deviceId || "";
  if (!secondary && activeWorkspaceKey()?.deviceId && device !== activeWorkspaceKey()?.deviceId) return null;
  const basename = encodeURIComponent(sessionId).replace(/\*/g, "%2A");
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(basename);
  return {
    key,
    title: secondary ? secondarySessionTitle() : activeSession()?.sessionName || sessionId,
    sessionId,
    workspaceId,
    root: workspace.rootPath,
    remote: isRemoteWorkspace(workspace),
    device,
    file: (reserved ? "@" : "") + basename + ".excalidraw",
    connection: backendConnection(),
  };
}

export const pendingBoardDiagram = signal<{ owner: BoardOwner; source: string; id: string } | null>(null);
let sequence = 0;
export interface BoardReview {
  id: string;
  sessionId: string;
  turnId: string;
  revisions: [string, number, number][];
  proposal: {
    summary: string;
    scenePatch?: {
      delete: string[];
      upsert: {id: string; type: string; text?: string; name?: string; startBinding?: {elementId: string}; endBinding?: {elementId: string}}[];
    };
    drawingEdits?: Record<string, string>[];
    boardCreates?: {
      notes?: { text: string }[];
      arrows?: { from: string; to: string; label?: string }[];
      mermaid?: string;
    };
  };
}
export function boardReviewSummary(review: BoardReview) {
  const patch = review.proposal.scenePatch;
  if (!patch) return review.proposal.summary;
  const captured = new Set(review.revisions.map(([id]) => id));
  const updated = patch.upsert.filter(el => captured.has(el.id)).length;
  const added = patch.upsert.length - updated;
  const parts: string[] = [];
  if (added) parts.push(tr("board.addedCount", { count: formatCount(added) }));
  if (updated) parts.push(tr("board.updatedCount", { count: formatCount(updated) }));
  if (patch.delete.length) parts.push(tr("board.deletedCount", { count: formatCount(patch.delete.length) }));
  return parts.join(" · ");
}
export type ReviewAction = "preview" | "apply" | "view";
export interface BoardReviewRequest { owner: BoardOwner; turnId: string; reviewId: string; action: ReviewAction }
export const requestedBoardReview = signal<BoardReviewRequest | null>(null);
function focusBoardOwner(sessionKey: string | null) {
  if (sessionKey && splitPaneOpen()) {
    if (secondarySessionKey() === sessionKey) focusPane(1);
    else if (activeSessionKey() === sessionKey) focusPane(0);
  }
  const owner = sessionBoardOwner();
  return owner?.key === sessionKey ? owner : null;
}
export function openSessionReview(turnId: string, sessionKey: string | null, reviewId: string, action: ReviewAction) {
  const owner = focusBoardOwner(sessionKey);
  if (owner) {
    if (requestedBoardReview()) return;
    requestedBoardReview.set({ owner, turnId, reviewId, action });
    openSessionWhiteboard(owner);
  }
}
export function openSessionDiagram(source: string, sessionKey: string | null) {
  const owner = focusBoardOwner(sessionKey);
  if (owner) {
    pendingBoardDiagram.set({ owner, source, id: "diagram-" + ++sequence });
    openSessionWhiteboard(owner);
  }
}
export function validBoardScene(raw: string): boolean {
  try {
    const s = JSON.parse(raw);
    return (
      s?.type === "excalidraw" &&
      s.version === 2 &&
      Array.isArray(s.elements) &&
      s.elements.every(
        (el: any) =>
          el &&
          typeof el.id === "string" &&
          typeof el.type === "string" &&
          Number.isFinite(el.x) &&
          Number.isFinite(el.y),
      ) &&
      (s.files == null || (typeof s.files === "object" && !Array.isArray(s.files)))
    );
  } catch {
    return false;
  }
}

/** One host-backed document per conversation. A queued save retains its original device and workspace. */
export class SessionBoardFile {
  readonly state = signal<"loading" | "ready" | "saving" | "error" | "conflict">("loading");
  readonly owner: BoardOwner;
  readonly directory: string;
  readonly path: string;
  readonly relative: string;
  scene: string | null = null;
  private base: string | null = null;
  private writing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private hash = "";
  private revision = 0;
  private readTicket = 0;
  loaded = false;
  constructor(owner: BoardOwner) {
    this.owner = owner;
    this.relative = ".openbitfun/whiteboards/" + owner.file;
    this.directory = joinWorkspacePath(owner.root, ".openbitfun/whiteboards", owner.remote);
    this.path = joinWorkspacePath(this.directory, owner.file, owner.remote);
  }
  private get route() {
    if (backendConnection() !== this.owner.connection) throw new Error("Whiteboard host changed");
    return { target: this.owner.device };
  }
  async read(): Promise<string | null> {
    const exists = await invokeCommand<boolean>(
      "check_path_exists",
      { workspaceId: this.owner.workspaceId, path: this.path },
      this.route,
    );
    if (exists === false) return null;
    if (exists !== true) throw new Error(tr("board.unavailable"));
    const raw = await readFileContent(this.owner.workspaceId, this.path, undefined, this.route);
    if (!validBoardScene(raw)) throw new Error("Invalid whiteboard document");
    return raw;
  }
  private async exists(path: string) {
    const result = await invokeCommand<boolean>(
      "check_path_exists",
      { workspaceId: this.owner.workspaceId, path },
      this.route,
    );
    if (typeof result !== "boolean") throw new Error(tr("board.unavailable"));
    return result;
  }
  private get libraryPath() {
    return joinWorkspacePath(this.directory, "library.excalidrawlib", this.owner.remote);
  }
  async readLibrary() {
    if (!(await this.exists(this.libraryPath))) return { content: null, revision: "" };
    const content = await readFileContent(this.owner.workspaceId, this.libraryPath, undefined, this.route);
    const revision = await contentHash(content);
    if (!revision) throw new Error(tr("board.libraryFailed"));
    return { content, revision };
  }
  async writeLibrary(content: string, revision: string) {
    if (!/^(?:[a-f0-9]{64})?$/.test(revision)) throw new Error(tr("board.libraryFailed"));
    await this.write(this.libraryPath, content, revision);
  }
  private async readReview(path: string): Promise<BoardReview> {
    const raw = await readFileContent(this.owner.workspaceId, path, undefined, this.route);
    const review = JSON.parse(raw);
    if (
      review?.sessionId !== this.owner.sessionId ||
      typeof review.proposal?.summary !== "string" ||
      typeof review.turnId !== "string" ||
      !/^[a-f0-9]{64}$/.test(review.id) ||
      !Array.isArray(review.revisions)
    )
      throw new Error(tr("board.operationFailed"));
    return review;
  }
  async reviewForTurn(turnId: string) {
    const [owner, turn] = await Promise.all([contentHash(this.owner.sessionId), contentHash(turnId)]);
    if (!owner || !turn) throw new Error(tr("board.operationFailed"));
    for (const kind of ["-scene-review-", "-review-"]) {
      const path = joinWorkspacePath(this.directory, owner + kind + turn + ".json", this.owner.remote);
      if (!(await this.exists(path))) continue;
      const review = await this.readReview(path);
      if (review.turnId !== turnId) throw new Error(tr("board.operationFailed"));
      return review;
    }
    return null;
  }
  async reviewFiles(): Promise<string[]> {
    const prefix = await contentHash(this.owner.sessionId);
    if (!prefix) throw new Error(tr("board.operationFailed"));
    if (!(await this.exists(this.directory))) return [];
    const entries = await getDirectoryChildren(this.owner.workspaceId, this.directory, this.route);
    const names = entries.filter(
      (e) =>
        !e.isDirectory &&
        e.name.startsWith(prefix + "-") &&
        /^[a-f0-9]{64}-(?:scene-)?review-[a-f0-9]{64}\.json$/.test(e.name),
    );
    return names.map(e => e.name);
  }
  async reviews(): Promise<BoardReview[]> {
    const files = await this.reviewFiles();
    return Promise.all(files.map(file => this.readReview(joinWorkspacePath(this.directory, file, this.owner.remote))));
  }
  get dirty() {
    return this.scene !== this.base;
  }
  async load(replacingDraft?: string) {
    const ticket = ++this.readTicket,
      revision = this.revision;
    const raw = await this.read();
    const hash = raw === null ? "" : await contentHash(raw);
    if (hash === null) throw new Error("Cannot verify the whiteboard revision");
    if (
      this.writing ||
      (this.dirty && this.scene !== replacingDraft) ||
      ticket !== this.readTicket ||
      revision !== this.revision
    )
      return false;
    const changed = !this.loaded || raw !== this.base;
    this.loaded = true;
    this.hash = hash;
    this.scene = this.base = raw;
    this.state.set("ready");
    return changed;
  }
  change(raw: string) {
    if (!this.loaded || raw === this.scene || !validBoardScene(raw)) return;
    this.revision++;
    this.scene = raw;
    if (untracked(this.state) === "conflict") return;
    clearTimeout(this.timer);
    this.state.set("saving");
    this.timer = setTimeout(() => void this.save().catch(() => {}), 250);
  }
  async writeNew(name: string, raw: string) {
    const path = joinWorkspacePath(this.directory, name, this.owner.remote);
    await this.write(path, raw, "");
    return path;
  }
  private async write(path: string, content: string, expectedHash: string) {
    if (!expectedHash) {
      const exists = await invokeCommand<boolean>(
        "check_path_exists",
        { workspaceId: this.owner.workspaceId, path: this.directory },
        this.route,
      );
      if (!exists) await createWorkspaceDirectory(this.owner.workspaceId, this.directory, this.route);
    }
    await invokeCommand(
      "write_file_content",
      {
        workspaceId: this.owner.workspaceId,
        workspacePath: this.owner.root,
        filePath: path,
        content,
        expectedHash,
      },
      this.route,
    );
  }
  save(): Promise<void> {
    clearTimeout(this.timer);
    if (this.writing) return this.writing;
    if (!this.dirty) return Promise.resolve();
    this.writing = (async () => {
      while (this.scene !== this.base && this.scene !== null) {
        const next = this.scene,
          hash = await contentHash(next);
        if (hash === null) throw new Error("Cannot verify the whiteboard revision");
        await this.write(this.path, next, this.hash);
        this.base = next;
        this.hash = hash;
      }
      this.state.set("ready");
    })()
      .catch((error) => {
        this.state.set(String(error).includes("FILE_CONFLICT") ? "conflict" : "error");
        throw error;
      })
      .finally(() => {
        this.writing = undefined;
      });
    return this.writing;
  }
  /** Preserve both versions before refreshing a conflicting drawing. */
  async recover() {
    if (this.scene && this.dirty) {
      const draft = this.scene;
      await this.writeNew(
        this.owner.file.replace(/\.excalidraw$/, "-draft-" + Date.now() + ".excalidraw"),
        draft,
      );
      if (this.scene !== draft) throw new Error(tr("board.conflict"));
      await this.load(draft);
      return;
    }
    await this.load();
  }
}

// All visible turn footers share one directory listing per pane, including
// drafts made through a deferred tool or RunCode whose transcript is abbreviated.
type BoardReviewIndex = { doc: SessionBoardFile; files?: Promise<Set<string>> };
const paneReviewIndexes = [signal<BoardReviewIndex | null>(null), signal<BoardReviewIndex | null>(null)];

export function invalidateBoardReviews(owner: BoardOwner) {
  for (const slot of paneReviewIndexes) {
    const indexed = slot()?.doc.owner;
    if (indexed?.key === owner.key && indexed.connection === owner.connection) slot.set(null);
  }
}

export async function chatBoardReview(owner: BoardOwner, pane: 0 | 1, turnId: string, attached: boolean) {
  if (!attached && !rendererAssets()?.whiteboardScript) return null;
  const slot = paneReviewIndexes[pane]!;
  let index = slot();
  if (!index || index.doc.owner.connection !== owner.connection || index.doc.owner.key !== owner.key ||
      index.doc.owner.workspaceId !== owner.workspaceId || index.doc.owner.root !== owner.root) {
    index = { doc: new SessionBoardFile(owner) };
    slot.set(index);
  }
  if (!attached) {
    index.files ??= index.doc.reviewFiles().then(names => new Set(names));
    const [files, session, turn] = await Promise.all([index.files, contentHash(owner.sessionId), contentHash(turnId)]);
    if (!files.has(session + "-scene-review-" + turn + ".json") && !files.has(session + "-review-" + turn + ".json")) return null;
  }
  const review = await index.doc.reviewForTurn(turnId);
  if (!review) return null;
  return { id: review.id, summary: boardReviewSummary(review) };
}

const documents = new WeakMap<BackendConnection, Map<string, { doc: SessionBoardFile; users: number }>>();
/** Include in-flight edits alongside composer drafts when requesting a blank session. */
export function sessionsWithUnsavedBoards(device: string, workspaceId: string): string[] {
  const ids: string[] = [];
  for (const { doc } of documents.get(backendConnection())?.values() ?? []) {
    if (doc.dirty && doc.owner.workspaceId === workspaceId && (!fleetActive() || doc.owner.device === device))
      ids.push(doc.owner.sessionId);
  }
  return ids;
}

export function boardDocument(owner: BoardOwner) {
  let files = documents.get(owner.connection);
  if (!files) {
    files = new Map();
    documents.set(owner.connection, files);
  }
  const key = JSON.stringify([owner.key, owner.workspaceId, owner.root]);
  const entry = files.get(key) ?? { doc: new SessionBoardFile(owner), users: 0 };
  entry.users++;
  files.set(key, entry);
  return {
    doc: entry.doc,
    release() {
      entry.users--;
      void entry.doc
        .save()
        .then(() => {
          if (entry.users === 0 && !entry.doc.dirty && files.get(key) === entry) files.delete(key);
        })
        .catch(() => {
          /* Keep the unsaved drawing available when the user reopens this pane. */
        });
    },
  };
}
/** Bind a composer turn to its own editable board, even while the inspector is closed. */
export async function sessionBoardMessageMetadata(
  pane: 0 | 1,
  sessionKey: string,
  metadata?: Record<string, unknown>,
) {
  if (metadata?.whiteboardContext || !rendererAssets()?.whiteboardScript) return metadata;
  const owner = boardOwnerForPane(pane);
  if (!owner || owner.key !== sessionKey) return metadata;
  const visible = auxPaneOpen() && auxPaneTab() === "whiteboard" && inspectorBoardOwner()?.key === owner.key;
  const key = JSON.stringify([owner.key, owner.workspaceId, owner.root]);
  const doc = documents.get(owner.connection)?.get(key)?.doc;
  if (doc?.dirty) await doc.save();
  if (backendConnection() !== owner.connection) throw new Error(tr("board.unavailable"));
  return {
    ...metadata,
    whiteboardContext: {
      sessionId: owner.sessionId, workspaceId: owner.workspaceId, scope: "session",
      visible, reviewFormats: ["scene_patch_v1"],
    },
  };
}

export async function attachBoardSnapshot(
  doc: SessionBoardFile,
  scope: "board" | "selection",
  scene: string,
  png: string,
) {
  if (!validBoardScene(scene) || (png ? !png.startsWith("data:image/png;base64,") : scope === "selection"))
    throw new Error("Invalid board attachment");
  if (backendConnection() !== doc.owner.connection) throw new Error("Whiteboard host changed");
  const draft = captureSessionDraft(doc.owner.key);
  const id = globalThis.crypto?.randomUUID?.() ?? Date.now() + "-" + Math.random().toString(36).slice(2);
  const label = tr(scope === "board" ? "board.whole" : "board.selection");
  const [prefix, snapshotId, digest] = await Promise.all([
    contentHash(doc.owner.sessionId),
    contentHash(id),
    contentHash(scene),
  ]);
  if (!prefix || !snapshotId || !digest) throw new Error(tr("board.operationFailed"));
  const name = prefix + "-snapshot-" + snapshotId + ".excalidraw";
  if (scope === "board") {
    if (doc.scene === null) doc.change(scene);
    await doc.save();
  }
  const path = await doc.writeNew(name, scene);
  draft.update((old) => ({
    ...old,
    files: [
      ...old.files.filter((file) => !file.whiteboardContext),
      {
        id: "board-file-" + id,
        whiteboardContext: {
          sessionId: doc.owner.sessionId,
          workspaceId: doc.owner.workspaceId,
          scope,
          snapshotId,
          reviewFormats: ["scene_patch_v1"],
          digest,
        },
        name: label + ".excalidraw",
        relativePath: ".openbitfun/whiteboards/" + name,
        path,
        isDirectory: false,
        source: "file",
      },
    ],
    images: !png
      ? old.images.filter((image) => !image.id.startsWith("board-image-"))
      : [
          ...old.images.filter((image) => !image.id.startsWith("board-image-")),
          {
            id: "board-image-" + id,
            name: label + ".png",
            mimeType: "image/png",
            fileSize: Math.floor(((png.length - 22) * 3) / 4),
            dataUrl: png,
          },
        ],
  }));
}
