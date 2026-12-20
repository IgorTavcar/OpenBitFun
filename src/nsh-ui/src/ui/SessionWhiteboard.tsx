import {
  cleanup,
  effect,
  openUrl,
  Picker,
  platform,
  signal,
  untracked,
  View,
  WebView,
  type Size,
  type WebViewRef,
} from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { Button, IconButton } from "../../../../design-system/packages/nsh-ui/src/controls";
import { Alert, Empty, LoadingState } from "../../../../design-system/packages/nsh-ui/src/feedback";
import { ToolbarGroup } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { rendererAssets } from "../documentRenderers";
import { listenEvent, localBinaryFileExport } from "../bridge";
import { runningTurnOf } from "../state";
import { currentLocale, localizeHostError, tr } from "../i18n";
import {
  attachBoardSnapshot,
  boardDocument,
  invalidateBoardReviews,
  pendingBoardDiagram,
  requestedBoardReview,
  type BoardReviewRequest,
  inspectorBoardOwner,
  type BoardOwner,
} from "../sessionWhiteboard";
import { componentAppearance, palette, resolvedScheme, space } from "../theme";
import { readRendererAsset, resolveBrowserAsset } from "./documentRendererAssets";
import { Icon } from "./icons";
import { toolBarStyle } from "./workbenchLayout";
import { pushToast } from "./overlays";
import { BoardProposalPreview, readBoardPreview, type BoardPreview } from "./BoardProposalPreview";

// Excalidraw owns the image settings and encoding. Only the controller shell
// chooses the save destination, including for a board on a remote workspace.
const exportTypes = new Map([
  ["png", "image/png"],
  ["svg", "image/svg+xml"],
  ["excalidrawlib", "application/vnd.excalidrawlib+json"],
  ["excalidraw", "application/vnd.excalidraw+json"],
]);

function boardHtml(scripts: string[] = []) {
  const esc = (u: string) => u.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const origins = [...new Set(scripts.map(u => new URL(u).origin))];
  const scriptOrigin = origins.length > 0 ? origins.join(" ") : "'none'";
  const csp = `default-src 'none'; script-src ${scriptOrigin}; style-src 'unsafe-inline'; font-src data: blob:; img-src data: blob:; connect-src data: blob:`;
  const tags = scripts.map(u => `<script src="${esc(u)}"></script>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body,#root{height:100%;margin:0;overflow:hidden}</style>
    </head><body><div id="root"></div>${tags}</body></html>`;
}

function boardAppearance() {
  return {
    dark: resolvedScheme() === "dark",
    noteStyle: {
      paper: palette().warningSoft,
      border: palette().warningBorder,
    },
  };
}

export function SessionWhiteboard() {
  const owner = inspectorBoardOwner;
  return (
    <UiTheme.Provider value={componentAppearance()}>
      <If when={owner()} else={<Empty description={tr("board.needSession")} />}>
        <Each of={owner() ? [owner()!.connection] : []} key={(connection) => connection}>
          {() => (
            <Each
              of={owner() ? [owner()!] : []}
              key={(item) => JSON.stringify([item.key, item.workspaceId, item.root])}
            >
              {(item) => <BoardPane owner={item()} />}
            </Each>
          )}
        </Each>
      </If>
    </UiTheme.Provider>
  );
}

function BoardPane(props: { owner: BoardOwner }) {
  const { doc, release } = boardDocument(props.owner);
  const html = signal(""),
    mounted = signal(false),
    notice = signal(""),
    failed = signal(false),
    busy = signal(false);
  const preview = signal<BoardPreview | null>(null);
  const viewport = signal<Size>({ width: 0, height: 0 });
  let inFlight: BoardReviewRequest | null = null;
  function ownRequest() {
    const r = requestedBoardReview();
    return r?.owner.key === props.owner.key && r.owner.connection === props.owner.connection ? r : null;
  }
  function finishRequest(request: BoardReviewRequest | null) {
    if (request && requestedBoardReview() === request) requestedBoardReview.set(null);
    if (inFlight === request) inFlight = null;
  }
  const isWeb = platform.os === "web";
  let frame: WebViewRef | null = null,
    script = "",
    disposed = false,
    inserting = "",
    opening = 0;
  let deadline: ReturnType<typeof setTimeout>;
  function send(type: string, fields: Record<string, unknown> = {}) {
    frame?.postMessage(JSON.stringify({ channel: "session-whiteboard", type, ...fields }));
  }
  function closePreview() {
    if (!preview()) return;
    preview.set(null);
    send("closePreview");
  }
  function error(message: string) {
    if (!disposed) {
      notice.set(message);
      busy.set(false);
    }
  }
  async function open(readDisk = true) {
    const ticket = ++opening;
    if (inFlight) finishRequest(inFlight);
    html.set("");
    mounted.set(false);
    busy.set(false);
    failed.set(false);
    notice.set("");
    inserting = "";
    preview.set(null);
    clearTimeout(deadline);
    try {
      const assets = rendererAssets();
      const asset = assets?.whiteboardScript;
      const mermaidAsset = assets?.mermaidScript;
      if (!asset || !(await WebView.available())) throw new Error(tr("board.unavailable"));
      const requiredAssets = mermaidAsset ? [mermaidAsset, asset] : [asset];
      const [renderers] = await Promise.all([
        Promise.all(requiredAssets.map(u => (isWeb ? resolveBrowserAsset(u) : readRendererAsset(u)))),
        readDisk && !doc.dirty ? doc.load() : Promise.resolve(),
      ]);
      if (disposed || ticket !== opening) return;
      script = isWeb ? "" : renderers.join("\n");
      html.set(boardHtml(isWeb ? renderers : []));
      deadline = setTimeout(() => {
        if (!disposed && !mounted()) {
          failed.set(true);
          finishRequest(ownRequest());
          error(tr("board.unavailable"));
        }
      }, 45000);
    } catch (e) {
      if (!disposed && ticket === opening) {
        failed.set(true);
        finishRequest(ownRequest());
        error(String(e));
      }
    }
  }
  async function reload() {
    if (doc.dirty) {
      if (doc.state() === "conflict") await doc.recover();
      else await doc.save();
    }
    await open();
    invalidateBoardReviews(props.owner);
  }
  const stop = listenEvent<{ sessionId?: string; session_id?: string }>(
    "agentic://dialog-turn-completed",
    async (event, meta) => {
      if (
        !mounted() ||
        (event.sessionId ?? event.session_id) !== props.owner.sessionId ||
        (meta.origin && meta.origin !== props.owner.device)
      )
        return;
      if (busy() || doc.dirty) return;
      busy.set(true);
      try {
        if ((await doc.load()) && !disposed) await open(false);
      } catch (e) {
        error(String(e));
      } finally {
        if (!disposed) busy.set(false);
      }
    },
  );
  cleanup(() => {
    disposed = true;
    finishRequest(ownRequest());
    stop();
    clearTimeout(deadline);
    release();
  });
  void open();
  effect(() => {
    if (mounted()) send("appearance", boardAppearance());
  });
  effect(() => {
    const request = pendingBoardDiagram();
    if (
      !mounted() ||
      !request ||
      request.owner.key !== props.owner.key ||
      request.owner.connection !== props.owner.connection ||
      request.id === inserting
    )
      return;
    inserting = request.id;
    untracked(() => send("mermaid", { id: request.id, source: request.source }));
  });
  effect(() => {
    const request = ownRequest();
    if (!request) return;
    if (failed()) {
      untracked(() => finishRequest(request));
      return;
    }
    if (inFlight === request || !mounted() || busy()) return;
    inFlight = request;
    untracked(() => void dispatchReview(request));
  });
  async function dispatchReview(request: BoardReviewRequest) {
    busy.set(true);
    notice.set("");
    try {
      if (request.action === "view") {
        closePreview();
        finishRequest(request);
        busy.set(false);
        return;
      }
      if (preview()?.id !== request.reviewId) closePreview();
      if (doc.state() === "conflict") throw new Error(tr("board.conflict"));
      const latest = await doc.reviewForTurn(request.turnId);
      if (disposed || requestedBoardReview() !== request) return;
      if (latest?.id !== request.reviewId || runningTurnOf(props.owner.sessionId, props.owner.device) === request.turnId)
        throw new Error(tr("board.stale"));
      send(request.action === "apply" ? "applyProposal" : "previewProposal", { review: latest });
    } catch (e) {
      finishRequest(request);
      error(String(e));
    }
  }
  function attach(scope: string) {
    busy.set(true);
    notice.set("");
    send("attach", { scope });
  }
  async function receive(raw: string) {
    if (disposed) return;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m?.channel !== "session-whiteboard") return;
    if (m.type === "openLink" && typeof m.url === "string") {
      try {
        const url = new URL(m.url);
        if (!["https:", "http:", "mailto:"].includes(url.protocol)) throw new Error(tr("board.operationFailed"));
        await openUrl(url.href);
      } catch (cause) {
        error(localizeHostError(cause));
      }
      return;
    }
    if (m.type === "ready")
      send("init", {
        scene: doc.scene,
        libraryIO: true,
        fileExport: !!localBinaryFileExport(),
        previewFormat: isWeb ? "svg" : "png",
        lang: currentLocale(),
        ...boardAppearance(),
      });
    if (m.type === "exportFile" && typeof m.id === "string") {
      const ticket = opening;
      try {
        const exporter = localBinaryFileExport();
        const fileName = typeof m.fileName === "string" ? m.fileName.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_") : "";
        const mimeType = exportTypes.get(fileName.split(".").pop()?.toLowerCase() ?? "");
        if (!exporter || !mimeType || typeof m.base64 !== "string" || !m.base64) throw new Error(tr("board.operationFailed"));
        const outcome = await exporter.run({ title: tr("files.saveFile"), fileName, mimeType, base64: m.base64 });
        if (!disposed && opening === ticket) send("exportResult", { id: m.id, cancelled: outcome === "cancelled" });
      } catch (cause) {
        if (!disposed && opening === ticket) {
          const message = localizeHostError(cause);
          send("exportResult", { id: m.id, error: message });
          error(message);
        }
      }
      return;
    }
    if (m.type === "libraryLoadFailed") error(tr("board.libraryFailed"));
    if (m.type === "library" && typeof m.id === "string") {
      const ticket = opening;
      let result: { content?: string | null; revision?: string } = {};
      try {
        switch (m.action) {
          case "browse":
            await openUrl("https://libraries.excalidraw.com/");
            if (!disposed) pushToast(tr("board.libraryDownloadHint"), "info");
            break;
          case "pick": {
            const [picked] = await Picker.pickFiles({
              filters: [{ name: "Excalidraw", extensions: ["excalidrawlib", "json"] }],
            });
            if (picked && !picked.file) throw new Error(tr("board.libraryFailed"));
            result.content = picked?.file ? await picked.file.text() : null;
            break;
          }
          case "load":
            result = await doc.readLibrary();
            break;
          case "save":
            if (typeof m.content !== "string" || typeof m.revision !== "string") throw new Error(tr("board.libraryFailed"));
            await doc.writeLibrary(m.content, m.revision);
            break;
          default: return;
        }
        if (!disposed && opening === ticket) send("libraryResult", { id: m.id, ...result });
      } catch (cause) {
        if (!disposed && opening === ticket) {
          const message = tr("board.libraryFailed") + " · " + String(cause);
          send("libraryResult", { id: m.id, error: message });
          error(message);
        }
      }
      return;
    }
    if (m.type === "mounted") {
      clearTimeout(deadline);
      mounted.set(true);
    }
    if (m.type === "change" && mounted() && typeof m.scene === "string") doc.change(m.scene);
    if (m.type === "previewed" && inFlight?.action === "preview" && inFlight.reviewId === m.id) {
      const drawing = readBoardPreview(m);
      finishRequest(inFlight);
      busy.set(false);
      if (!drawing) {
        send("closePreview");
        error(tr("board.operationFailed"));
      } else {
        preview.set(drawing);
      }
    }
    if (m.type === "previewClosed" && m.id === preview()?.id) preview.set(null);
    if (m.type === "alreadyExists" && inFlight?.reviewId === m.id) {
      finishRequest(inFlight);
      busy.set(false);
      pushToast(tr("board.alreadyExists"), "info");
    }
    if (m.type === "stale") {
      finishRequest(inFlight);
      error(tr("board.stale"));
    }
    if (m.type === "applied" && typeof m.scene === "string") {
      doc.change(m.scene);
      try {
        await doc.save();
        if (!disposed) pushToast(tr("board.applied"), "info");
      } catch (e) {
        error(String(e));
      } finally {
        finishRequest(inFlight);
        if (!disposed) busy.set(false);
      }
    }
    if (m.type === "empty") error(tr("board.empty"));
    if (m.type === "error") {
      if (m.id && inFlight?.reviewId === m.id) finishRequest(inFlight);
      error(tr("board.operationFailed"));
      if (!mounted()) failed.set(true);
    }
    if (
      (m.type === "inserted" || m.type === "error") &&
      m.id &&
      m.id === inserting &&
      pendingBoardDiagram()?.id === m.id
    )
      pendingBoardDiagram.set(null);
    if (
      m.type === "attachment" &&
      busy() &&
      (m.scope === "selection" || m.scope === "board") &&
      typeof m.png === "string" &&
      typeof m.scene === "string"
    ) {
      try {
        await attachBoardSnapshot(doc, m.scope, m.scene, m.png);
        if (!disposed) pushToast(tr("board.attached", { session: props.owner.title }), "info");
      } catch (e) {
        error(String(e));
      } finally {
        if (!disposed) busy.set(false);
      }
    }
  }
  return (
    <View testID="session-whiteboard-pane" style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      <View role="toolbar" accessibilityLabel={tr("tools.whiteboard")}
        testID={"whiteboard-actions-" + props.owner.sessionId}
        style={toolBarStyle()}
      >
        <ToolbarGroup style={{ flex: 1, flexWrap: "wrap" }}>
          <If when={preview()} else={<>
            <Button
              size="sm"
              variant="quiet"
              leading={<Icon name="plus" size={space.md} color={palette().textSecondary} />}
              style={{ paddingHorizontal: space.chip }}
              label={tr("board.note")}
              disabled={!mounted() || busy()}
              onPress={() => send("note")}
            />
            <View style={{ flex: 1 }} />
            <Button
              size="sm"
              variant="quiet"
              style={{ paddingHorizontal: space.chip }}
              label={tr("board.attachSelection")}
              disabled={!mounted() || busy()}
              onPress={() => attach("selection")}
            />
            <Button
              size="sm"
              variant="quiet"
              style={{ paddingHorizontal: space.chip }}
              label={tr("board.attachWhole")}
              disabled={!mounted() || busy()}
              onPress={() => attach("board")}
            />
          </>}>
            <Button size="sm" variant="secondary" label={tr("board.closePreview")} onPress={closePreview} />
          </If>
          <IconButton
            disabled={busy()}
            icon={<Icon name="refresh" size={space.md} color={palette().textSecondary} />}
            size="xs"
            testID="whiteboard-reload"
            label={tr("board.reload")}
            tooltip={tr("board.reload")}
            onPress={() => void reload().catch((e) => error(String(e)))}
          />
        </ToolbarGroup>
      </View>
      <If when={Boolean(notice()) || doc.state() === "error" || doc.state() === "conflict"}>
        <Alert tone={doc.state() === "conflict" ? "warning" : "danger"}
          message={notice() || tr(doc.state() === "conflict" ? "board.conflict" : "board.saveFailed")}
          style={{ marginHorizontal: space.sm }} />
      </If>
      <If when={!mounted() && !failed()}>
        <LoadingState label={tr("common.loading")} style={{ alignItems: "center", padding: space.sm }} />
      </If>
      <If when={Boolean(html()) && !failed()}>
        <View style={{ flex: 1, minWidth: 0, minHeight: 0 }} onLayout={event => {
          const { width, height } = event.bounds.size;
          if (width !== viewport().width || height !== viewport().height) viewport.set({ width, height });
        }}>
          <WebView
            ref={(node) => {
              frame = node;
            }}
            html={html()}
            incognito
            accessibilityLabel="session-whiteboard-editor"
            onLoad={(event) => {
              if (
                script &&
                (!event.url ||
                  ["about:blank", "about:srcdoc"].includes(event.url) ||
                  event.url.startsWith("data:text/html"))
              )
                frame?.injectJavaScript(script);
            }}
            onMessage={(event) => void receive(event.data)}
            onError={() => {
              preview.set(null);
              failed.set(true);
              error(tr("board.unavailable"));
            }}
            accessibilityElementsHidden={Boolean(preview())}
            style={preview()
              ? { position: "absolute", left: -40000, top: 0, width: viewport().width, height: viewport().height }
              : { flex: 1, minWidth: 0, minHeight: 0, backgroundColor: palette().canvas }}
          />
          <If when={preview()}>{drawing =>
            <BoardProposalPreview preview={drawing()} viewport={viewport()} onClose={closePreview}
              onError={() => error(tr("board.operationFailed"))} />
          }</If>
        </View>
      </If>
    </View>
  );
}
