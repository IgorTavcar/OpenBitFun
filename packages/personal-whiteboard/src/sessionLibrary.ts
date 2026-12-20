import type { ExcalidrawImperativeAPI, LibraryItems } from "@excalidraw/excalidraw/types";
import { newId } from "./id";

type Reply = { id: string; content?: string | null; revision?: string; error?: string };

export function sessionLibrary(post: (type: string, payload: Record<string, unknown>) => void) {
  // A reload creates a new guest. Late replies, including a cancelled file picker,
  // must never complete a request issued by the replacement editor.
  const pending = new Map<string, (reply: Reply) => void>();
  function request(action: string, fields: Record<string, unknown> = {}) {
    const id = newId();
    return new Promise<Reply>((resolve, reject) => {
      pending.set(id, reply => reply.error ? reject(new Error(reply.error)) : resolve(reply));
      post("library", { id, action, ...fields });
    });
  }
  let revision: string | undefined;
  return {
    receive(reply: Reply) {
      const finish = pending.get(reply.id);
      pending.delete(reply.id);
      finish?.(reply);
    },
    adapter: {
      async load({ source }: { source: "load" | "save" }) {
        revision = undefined;
        try {
          const result = await request("load");
          const data = result.content == null ? null : JSON.parse(result.content);
          if (result.content != null && (data?.type !== "excalidrawlib" || !Array.isArray(data.libraryItems))) {
            throw new Error("Invalid whiteboard library");
          }
          revision = result.revision;
          return data as { libraryItems: LibraryItems } | null;
        } catch (error) {
          if (source === "save") throw error;
          post("libraryLoadFailed", {});
          return null;
        }
      },
      async save({ libraryItems }: { libraryItems: LibraryItems }) {
        if (revision === undefined) throw new Error("Whiteboard library has not been loaded");
        const content = JSON.stringify({ type: "excalidrawlib", version: 2, libraryItems });
        await request("save", { content, revision });
      },
    },
    bindActions(editor: ExcalidrawImperativeAPI, onImportError: () => void) {
      const handleClick = (event: MouseEvent) => {
        const target = event.target instanceof Element ? event.target : null;
        const browse = target?.closest(".library-menu-browse-button");
        const load = target?.closest('[data-testid="lib-dropdown--load"]');
        if (!browse && !load) return;
        event.preventDefault();
        event.stopPropagation();
        if (browse) {
          void request("browse").catch(() => {}); // Host displays the OS error.
          return;
        }
        load?.closest(".library-menu-dropdown-container")?.querySelector<HTMLButtonElement>(".dropdown-menu-button")?.click();
        void request("pick").then(async reply => {
          if (reply.content == null) return;
          try {
            await editor.updateLibrary({
              libraryItems: new Blob([reply.content], { type: "application/json" }),
              merge: true, openLibraryMenu: true,
            });
          } catch {
            onImportError();
          }
        }).catch(() => {}); // File picker errors are shown by the host.
      };
      document.addEventListener("click", handleClick, true);
      return () => document.removeEventListener("click", handleClick, true);
    },
  };
}
