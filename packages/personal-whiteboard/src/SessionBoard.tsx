// Excalidraw document hosted directly by the main conversation's inspector.
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import {
  CaptureUpdateAction,
  Excalidraw,
  MainMenu,
  convertToExcalidrawElements,
  exportToBlob,
  exportToSvg,
  getSceneVersion,
  restoreElements,
  useHandleLibrary,
  useI18n,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import "./SessionBoard.css";
import type { ExcalidrawImperativeAPI, BinaryFiles } from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { clearSpot, mermaidElements, NEW_NOTE_SIZE } from "./boardCompose";
import { applySceneProposal, type SceneProposal } from "./sessionProposal";
import { selectionImageScale } from "./boardImageScale";
import { fitTextWidths } from "./textWidths";
import { sessionLibrary } from "./sessionLibrary";
import { enableFileExport, finishFileExport, readDataUrl } from "./sessionFileAccess";

type Scene = {
  type: "excalidraw";
  version: number;
  elements: readonly ExcalidrawElement[];
  files: BinaryFiles;
  openbitfunAppliedProposals?: string[];
  openbitfunRevisions?: Record<string, number[]>;
  appState?: { viewBackgroundColor?: string };
};
const channel = "session-whiteboard";
const post = (type: string, fields: Record<string, unknown> = {}) =>
  (window as Window & { nsh?: { postMessage(message: string): void } }).nsh?.postMessage(
    JSON.stringify({ channel, type, ...fields }),
  );
const root = createRoot(document.getElementById("root")!);
let editor: ExcalidrawImperativeAPI | undefined;
let lastVersion: number | undefined, lastFiles: BinaryFiles | undefined, lastBackground: string | undefined;
let initialized = false;
const applied = new Set<string>();
let applying = false;
function snapshot(elements: readonly ExcalidrawElement[], files: BinaryFiles, background?: string): Scene {
  const present = elements.filter((el) => !el.isDeleted);
  const used = new Set<string>(
    present.flatMap((el) => (el.type === "image" && el.fileId ? [el.fileId] : [])),
  );
  return {
    type: "excalidraw",
    version: 2,
    elements: present,
    ...(applied.size ? { openbitfunAppliedProposals: [...applied] } : {}),
    files: Object.fromEntries(Object.entries(files).filter(([id]) => used.has(id))),
    appState: { viewBackgroundColor: background },
  };
}
const library = sessionLibrary(post);
function Library({ api }: { api: ExcalidrawImperativeAPI }) {
  const { t } = useI18n();
  useHandleLibrary({ excalidrawAPI: api, adapter: library.adapter });
  useEffect(() => library.bindActions(api, () => {
    api.updateScene({ appState: { errorMessage: t("errors.importLibraryError") } });
  }), [api, t]);
  return null;
}
function SessionEditor({ scene, lang, libraryIO }: { scene: Scene | null; lang: string; libraryIO: boolean }) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [initialData] = useState(() => scene
    ? fitTextWidths(scene.elements ?? []).then(elements => ({ ...scene, elements, scrollToContent: true }))
    : undefined);
  return (
    <Excalidraw
      initialData={initialData}
      langCode={lang === "en-US" ? "en" : lang}
      aiEnabled={false}
      theme="light"
      autoFocus={false}
      handleKeyboardGlobally={false}
      detectScroll={false}
      UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false } }}
      excalidrawAPI={(api) => {
        editor = api;
        setApi(api);
      }}
      onLinkOpen={(el, event) => {
        event.preventDefault();
        if (el.link) post("openLink", { url: el.link });
      }}
      onChange={(elements, state, files) => {
        if (state.isLoading) return;
        const version = getSceneVersion(elements);
        if (lastVersion === undefined) post("mounted");
        if (
          lastVersion !== undefined &&
          (version !== lastVersion || state.viewBackgroundColor !== lastBackground || files !== lastFiles)
        ) {
          post("change", {
            scene: JSON.stringify(snapshot(elements, files, state.viewBackgroundColor), null, 2),
          });
        }
        lastVersion = version;
        lastFiles = files;
        lastBackground = state.viewBackgroundColor;
      }}
    >
      <MainMenu>
        <MainMenu.DefaultItems.SaveAsImage />
        <MainMenu.DefaultItems.SearchMenu />
        <MainMenu.DefaultItems.Help />
        <MainMenu.DefaultItems.ClearCanvas />
        <MainMenu.Separator />
        <MainMenu.DefaultItems.ChangeCanvasBackground />
      </MainMenu>
      {libraryIO && api && <Library api={api} />}
    </Excalidraw>
  );
}
async function attach(scope: "selection" | "board") {
  if (!editor) return;
  const state = editor.getAppState(),
    all = editor.getSceneElements(),
    selected = state.selectedElementIds;
  const chosen =
    scope === "board"
      ? all
      : all.filter(
          (el) => selected[el.id] || (el.type === "text" && el.containerId && selected[el.containerId]),
        );
  const isolated = scope === "selection" ? restoreElements(chosen, null, { repairBindings: true }) : chosen;
  const scene = snapshot(isolated, editor.getFiles(), state.viewBackgroundColor);
  delete scene.openbitfunAppliedProposals;
  if (scope === "selection")
    scene.openbitfunRevisions = Object.fromEntries(
      chosen.map((el) => [el.id, [el.version, el.versionNonce]]),
    );
  if (!chosen.length) {
    if (scope === "selection") post("empty");
    else post("attachment", { scope, png: "", scene: JSON.stringify(scene, null, 2) });
    return;
  }
  const blob = await exportToBlob({
    elements: scene.elements,
    files: scene.files,
    appState: { ...state, exportWithDarkMode: false, exportBackground: true },
    mimeType: "image/png",
    getDimensions(w: number, h: number) {
      const scale = selectionImageScale(w, h);
      return { width: Math.max(1, Math.ceil(w * scale)), height: Math.max(1, Math.ceil(h * scale)), scale };
    },
  });
  post("attachment", { scope, png: await readDataUrl(blob), scene: JSON.stringify(scene, null, 2) });
}
type NoteStyle = { paper: string; border: string };
let noteStyle: NoteStyle | undefined;
function addNote() {
  if (previewId || !editor || !noteStyle || editor.getAppState().viewModeEnabled) return;
  const state = editor.getAppState();
  const center = viewportCoordsToSceneCoords(
    { clientX: state.offsetLeft + state.width / 2, clientY: state.offsetTop + state.height / 2 },
    state,
  );
  const existing = editor.getSceneElements();
  const rect = clearSpot(
    { ...NEW_NOTE_SIZE, x: center.x - NEW_NOTE_SIZE.width / 2, y: center.y - NEW_NOTE_SIZE.height / 2 },
    existing,
  );
  const [note] = convertToExcalidrawElements([
    {
      type: "rectangle",
      ...rect,
      roughness: 0,
      fillStyle: "solid",
      backgroundColor: noteStyle.paper,
      customData: { stickyNote: true },
      strokeColor: noteStyle.border,
      strokeWidth: 1,
    },
  ]);
  editor.setActiveTool({ type: "selection" });
  editor.updateScene({
    elements: [...existing, note],
    appState: { selectedElementIds: { [note.id]: true } },
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  editor.scrollToContent(note);
  document.querySelector<HTMLElement>(".excalidraw")?.focus();
}
window.addEventListener("keydown", (event) => {
  if (
    event.key.toLowerCase() !== "n" ||
    event.isComposing ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !noteStyle
  )
    return;
  if (
    event.target instanceof HTMLElement &&
    event.target.closest("input, textarea, [contenteditable=true], [role=dialog]")
  )
    return;
  event.preventDefault();
  addNote();
});
async function insert(source: string) {
  if (!editor) return;
  const parsed = await fitTextWidths(await mermaidElements(source, { x: 0, y: 0 }));
  const existing = editor.getSceneElements();
  const x = existing.length
    ? existing.reduce((right, el) => Math.max(right, el.x + el.width), -Infinity) + 80
    : 0;
  const objects = parsed.map((el) => ({ ...el, x: el.x + x, y: el.y + (existing[0]?.y ?? 0) }));
  if (!objects.length) throw new Error("Unsupported Mermaid diagram");
  editor.updateScene({ elements: [...existing, ...objects], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
  editor.scrollToContent(objects, { fitToContent: true });
}
let previewId: string | undefined;
let rasterPreview = false;

function closePreview() {
  const id = previewId;
  previewId = undefined;
  if (id !== undefined) post("previewClosed", { id });
}

async function showPreview(id: string, elements: readonly ExcalidrawElement[], files: BinaryFiles) {
  const background = editor!.getAppState().viewBackgroundColor;
  let picture: { src: string; width: number; height: number } | null = null;
  const appState = { viewBackgroundColor: background, exportWithDarkMode: false, exportBackground: true };
  if (elements.length && rasterPreview) {
    // NSH's native SVG decoder uses system fonts. Paint with the editor's
    // own fonts and keep logical dimensions for the preview's 1:1 zoom.
    let width = 0, height = 0;
    const file = await exportToBlob({
      elements, files, appState, mimeType: "image/png",
      getDimensions(w: number, h: number) {
        width = w;
        height = h;
        const scale = Math.min(2, 4096 / Math.max(w, h, 1), Math.sqrt(8_000_000 / Math.max(w * h, 1)));
        return { width: Math.max(1, Math.ceil(w * scale)), height: Math.max(1, Math.ceil(h * scale)), scale };
      },
    });
    picture = { src: await readDataUrl(file), width, height };
  } else if (elements.length) {
    const svg = await exportToSvg({ elements, files, appState });
    const width = svg.width.baseVal.value || svg.viewBox.baseVal.width;
    const height = svg.height.baseVal.value || svg.viewBox.baseVal.height;
    const file = new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" });
    picture = { src: await readDataUrl(file), width, height };
  }
  closePreview();
  previewId = id;
  post("previewed", { id, background, picture });
}

async function runReview(review: SceneProposal, preview: boolean) {
  if (!editor || editor.getAppState().viewModeEnabled || applying) throw new Error("Unavailable");
  applying = true;
  try {
    const source = review.proposal.boardCreates?.mermaid;
    const diagram = source ? await mermaidElements(source, { x: 0, y: 0 }) : [];
    const previouslyApplied = applied.has(review.id);
    const current = editor.getSceneElements();
    const proposed = applySceneProposal(current, review, diagram, previouslyApplied);
    if (proposed === null) {
      if (preview) await showPreview(review.id, current, editor.getFiles());
      else {
        closePreview();
        post("alreadyExists", { id: review.id });
      }
      return;
    }
    const version = getSceneVersion(current);
    const elements = await fitTextWidths(proposed, new Set(current));
    // Never overwrite edits made while the proposal's fonts were loading.
    if (current !== editor.getSceneElements() || version !== getSceneVersion(current)) throw new Error("stale");
    const additions = review.proposal.scenePatch?.files ?? {};
    const files = Object.values(additions);
    for (const file of files) {
      const old = editor.getFiles()[file.id];
      if (old && old.dataURL !== file.dataURL) throw new Error("stale");
    }
    if (preview) {
      await showPreview(review.id, elements, { ...editor.getFiles(), ...additions });
      return;
    }
    applied.add(review.id);
    try {
      if (files.length) editor.addFiles(files);
      editor.updateScene({ elements, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    } catch (error) {
      if (!previouslyApplied) applied.delete(review.id);
      throw error;
    }
    closePreview();
    if (previouslyApplied) {
      const existing = new Set(current.map(el => el.id));
      const added = elements.filter(el => !existing.has(el.id));
      if (added.length) editor.scrollToContent(added, { fitToContent: true });
    }
    // Even a no-op label edit must persist the receipt alongside the scene.
    post("applied", {
      id: review.id,
      scene: JSON.stringify(
        snapshot(editor.getSceneElements(), editor.getFiles(), editor.getAppState().viewBackgroundColor),
        null,
        2,
      ),
    });
  } finally {
    applying = false;
  }
}
window.addEventListener("message", (event) => {
  if ((window.parent !== window && event.source !== window.parent) || typeof event.data !== "string") return;
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    return;
  }
  if (message?.channel !== channel) return;
  if (message.type === "appearance" || (message.type === "init" && !initialized)) {
    document.documentElement.dataset.whiteboardChrome = message.dark ? "dark" : "light";
    if (message.noteStyle) noteStyle = message.noteStyle;
  }
  if (message.type === "init" && !initialized) {
    initialized = true;
    rasterPreview = message.previewFormat === "png";
    if (message.fileExport) enableFileExport(post);
    const scene: Scene | null = message.scene ? JSON.parse(message.scene) : null;
    for (const id of scene?.openbitfunAppliedProposals ?? []) applied.add(id);
    root.render(<SessionEditor scene={scene} lang={message.lang} libraryIO={!!message.libraryIO} />);
  }
  if (message.type === "libraryResult") library.receive(message);
  if (message.type === "exportResult") finishFileExport(message);
  if (message.type === "closePreview") closePreview();
  if ((message.type === "applyProposal" || message.type === "previewProposal") && message.review) {
    void runReview(message.review, message.type === "previewProposal").catch((e) =>
      post(e.message === "stale" ? "stale" : "error", { id: message.review.id }),
    );
  }
  if (message.type === "note") addNote();
  if (message.type === "attach" && (message.scope === "selection" || message.scope === "board"))
    void attach(message.scope).catch(() => post("error"));
  if (message.type === "mermaid" && typeof message.source === "string") {
    closePreview();
    void insert(message.source).then(
      () => post("inserted", { id: message.id }),
      () => post("error", { id: message.id }),
    );
  }
});
post("ready");
