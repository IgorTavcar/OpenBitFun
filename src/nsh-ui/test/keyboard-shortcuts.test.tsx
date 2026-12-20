// End-to-end keyboard & cross-platform shortcut tests covering:
// - Windows Ctrl+S saving in visual Markdown RichEditor, Code Editor, and Assistants persona editor
// - macOS Ctrl+G Go to Line without colliding with Cmd+G Find Next
// - Ctrl+` Toggle Terminal, Mod+W Close Tab, Mod+F Find in Files & Transcript
// - Stuck keyboard / focus / Escape LIFO stack regressions
// - PromptReferenceEditor shell shortcut forwarding & Settings › Shortcuts

import { expect, open, test } from "nsh/test";
import { composerValue, createBackend, openToolScene } from "./support";

const WINDOWS = { width: 1280, height: 820, platform: "windows" as const };
const MACOS = { width: 1280, height: 820, platform: "macos" as const };

function filesBackend(fileContent: Record<string, string>) {
  const files = Object.keys(fileContent).map(path => ({
    name: path.split("/").pop() ?? path,
    path,
    isDirectory: false,
  }));
  const content: Record<string, string> = { ...fileContent };
  const backend = createBackend({ files, fileContent: content });
  const base = backend.handlers["openbitfun.invoke"];
  const writes: Array<{ filePath?: string; content?: string }> = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as {
      action?: string;
      request?: { filePath?: string; content?: string };
    };
    if (action === "write_file_content") {
      writes.push({ filePath: request?.filePath, content: request?.content });
      if (request?.filePath && typeof request.content === "string") {
        content[request.filePath] = request.content;
      }
      return { ok: true, value: null };
    }
    return base(data);
  };
  return { backend, writes };
}

test("Windows Ctrl+S saves edited Markdown in visual RichEditor mode and code in Editor mode", async () => {
  const mdPath = "/repo/README.md";
  const tsPath = "/repo/index.ts";
  const { backend, writes } = filesBackend({
    [mdPath]: "# Notes\n\nInitial paragraph.\n",
    [tsPath]: "export const value = 1;\n",
  });
  const app = await open("../App.tsx", { ...WINDOWS, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("README.md");
  await app.press("README.md");
  await app.waitFor("file-editor");

  // Edit Markdown in default visual (RichEditor) mode and press Ctrl+S.
  await app.type("file-editor", " updated");
  await app.keyboard.press("ctrl+s");
  await app.waitUntil(() => writes.some(entry => entry.filePath === mdPath));
  expect(writes[writes.length - 1]?.content).toContain("updated");

  // Switch to a code file (<Editor>), edit, and save with Ctrl+S.
  await app.press("index.ts");
  await app.waitFor("file-editor");
  await app.type("file-editor", "// edited\n");
  await app.keyboard.press("ctrl+s");
  await app.waitUntil(() => writes.some(entry => entry.filePath === tsPath));
  expect(writes[writes.length - 1]?.content).toContain("// edited");
});

test("macOS Ctrl+G opens Go to Line without hijacking Cmd+G, and Mod+F / Escape control Find", async () => {
  const tsPath = "/repo/main.ts";
  const { backend } = filesBackend({
    [tsPath]: "const alpha = 1;\nconst beta = alpha + 2;\nconst gamma = alpha + 3;\n",
  });
  const app = await open("../App.tsx", { ...MACOS, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("main.ts");
  await app.press("main.ts");
  await app.waitFor("file-editor");

  // Mod+F opens editor find bar; Escape dismisses it and returns focus to the editor.
  await app.keyboard.press("mod+f");
  await app.waitFor("file-find-input");
  await app.keyboard.press("escape");
  await app.waitFor("file-find-input", { state: "gone" });

  // Editor holds focus: Cmd+G on macOS must NOT open Go to Line (reserved for Find Next).
  await app.keyboard.press("mod+g");
  expect(app.shows("file-go-to-line-input")).toBe(false);

  // Ctrl+G opens Go to Line across all platforms.
  await app.keyboard.press("ctrl+g");
  await app.waitFor("file-go-to-line-input");
  await app.keyboard.press("escape");
  await app.waitFor("file-go-to-line-input", { state: "gone" });
});

test("Ctrl+` toggles Terminal pane, Mod+W closes active file tab, and Mod+F opens transcript search", async () => {
  const tsPath = "/repo/app.ts";
  const { backend } = filesBackend({ [tsPath]: "export const ready = true;\n" });
  const app = await open("../App.tsx", { ...WINDOWS, host: { handlers: backend.handlers } });

  // Mod+F in Sessions opens transcript search and Escape closes it.
  await app.waitFor("composer");
  await app.keyboard.press("mod+f");
  await app.waitFor("transcript-search-input");
  await app.keyboard.press("escape");
  await app.waitFor("transcript-search-input", { state: "gone" });

  // Ctrl+` opens Terminal in the auxiliary workbench pane and toggles it closed again.
  await app.keyboard.press("ctrl+`");
  await app.waitFor("aux-close");
  await app.keyboard.press("ctrl+`");
  await app.waitFor("aux-close", { state: "gone" });

  // Mod+W closes the active file tab in Files scene.
  await openToolScene(app, "files");
  await app.waitFor("app.ts");
  await app.press("app.ts");
  await app.waitFor("file-editor");
  await app.keyboard.press("mod+w");
  await app.waitFor("file-editor", { state: "gone" });
});

test("Slash popover does not hijack arrow keys after focus moves to Global Search, and PromptReferenceEditor forwards shell shortcuts", async () => {
  const backend = createBackend({
    files: [{ name: "README.md", path: "/repo/README.md", isDirectory: false }],
    fileContent: { "/repo/README.md": "# Readme\n" },
  });
  const app = await open("../App.tsx", { ...MACOS, host: { handlers: backend.handlers } });

  await app.waitFor("composer");
  await app.type("composer", "/");
  await app.waitFor("id:slash-command-list");

  // Open Global Search while `/` is still in composer; arrow navigation must move Global Search.
  await app.keyboard.press("mod+k");
  await app.waitFor("global-search-dialog");
  expect(app.shows("id:slash-command-list")).toBe(false);
  await app.keyboard.press("down");
  await app.keyboard.press("escape");
  await app.waitFor("global-search-dialog", { state: "gone" });
  expect(composerValue(app)).toBe("/");

  // Tab cycles categories. Enter attaches the selected file to the composer.
  await app.clear("composer");
  await app.type("composer", "@README");
  await app.waitFor("README.md");
  await app.keyboard.press("enter");
  await app.waitFor("file-attachment-README.md");
  await app.rightClick("text:README");
  await app.chooseMenuItem("Reveal in file manager");
  await app.waitUntil(() => backend.reveals.length === 1);
  expect(backend.reveals).toEqual(["/repo/README.md"]);

  // Insert an inline skill token to activate PromptReferenceEditor (<RichEditor>),
  // then verify Mod+K still opens Global Search instead of being swallowed by RichEditor.
  await app.type("composer", "[$code-review] ");
  await app.waitFor("composer-prompt-reference-skill-code-review");
  await app.keyboard.press("mod+k");
  await app.waitFor("global-search-dialog");
  await app.keyboard.press("escape");
  await app.waitFor("global-search-dialog", { state: "gone" });
});

test("Settings › Shortcuts lists new cross-platform actions", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...WINDOWS, host: { handlers: backend.handlers } });

  await app.keyboard.press("mod+,");
  await app.press("nav-settings-page-shortcuts");
  await app.waitFor("shortcut-keys-file.save");
  await app.waitFor("shortcut-keys-panel.toggleTerminal");
  await app.waitFor("shortcut-keys-tab.close");
  await app.waitFor("shortcut-keys-editor.goToLine");
  await app.waitFor("shortcut-keys-search.inView");
});

test("Web runtime uses browser-safe defaults for New Session (Alt+N) and Close Tab (Alt+W) and saves visual Markdown on Mod+S", async () => {
  const mdPath = "/repo/WEB.md";
  const { backend, writes } = filesBackend({ [mdPath]: "# Web\n\nHello.\n" });
  const app = await open("../App.tsx", {
    width: 1280,
    height: 820,
    platform: "web",
    host: { handlers: backend.handlers },
  });

  // Web Settings › Shortcuts must not show "Taken by the browser" on default bindings.
  await app.keyboard.press("mod+,");
  await app.press("nav-settings-page-shortcuts");
  await app.waitFor("shortcut-keys-chat.newSession");
  expect(app.texts()).not.toContain("Taken by the browser");

  // Visual Markdown editor saves via Mod+S on web too (via RichEditorPlugin forwarding).
  await openToolScene(app, "files");
  await app.waitFor("WEB.md");
  await app.press("WEB.md");
  await app.waitFor("file-editor");
  await app.type("file-editor", " web-edit");
  await app.keyboard.press("mod+s");
  await app.waitUntil(() => writes.some(entry => entry.filePath === mdPath));
  expect(writes[writes.length - 1]?.content).toContain("web-edit");

  // Alt+W closes the active file tab on web without colliding with browser Ctrl/Cmd+W.
  await app.keyboard.press("alt+w");
  await app.waitFor("file-editor", { state: "gone" });
});

test("PromptReferenceEditor stays responsive for cursor movement, Backspace, Shift+Enter, and Enter submit", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...WINDOWS, host: { handlers: backend.handlers } });

  await app.waitFor("composer");
  // Activate PromptReferenceEditor (<RichEditor>) via an inline skill reference token.
  // Focus and caret must carry seamlessly across the `<Input>` -> `<PromptReferenceEditor>` swap
  // without requiring an extra click!
  await app.type("composer", "[$code-review] abcd");
  await app.waitFor("composer-prompt-reference-skill-code-review");

  // Move caret left twice, delete 'b', insert newline with Shift+Enter, type 'next', and submit with Enter.
  await app.keyboard.press("left");
  await app.keyboard.press("left");
  await app.keyboard.press("backspace");
  await app.keyboard.press("shift+enter");
  await app.type("composer", "next");
  await app.keyboard.press("enter");

  await app.waitUntil(() => backend.userMessages.length > 0);
  expect(backend.userMessages[0]?.text).toContain("[$code-review]");
  expect(backend.userMessages[0]?.text).toContain("a\nnextcd");
});

test("Windows Ctrl+S saves edited Assistants persona Markdown document", async () => {
  const personaPath = "/tmp/assistants/asst-1/IDENTITY.md";
  const files: Record<string, string> = {
    [personaPath]: "# Persona\n\nSeeded body.\n",
  };
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  const writes: Array<{ filePath?: string; content?: string }> = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const action = args.action ?? "";
    const payload = args.request ?? {};
    if (action === "get_assistant_workspaces") {
      return {
        ok: true,
        value: [
          {
            id: "asst-1",
            name: "Muse",
            rootPath: "/tmp/assistants/asst-1",
            workspaceKind: "assistant",
            identity: { name: "Muse", vibe: "Calm", creature: "Fox", emoji: "🦊" },
          },
        ],
      };
    }
    if (action === "get_primary_assistant_workspace") return { ok: true, value: { id: "asst-1" } };
    if (action === "read_file_content") {
      const filePath = String(payload.filePath ?? "");
      if (filePath in files) return { ok: true, value: files[filePath] };
      return { ok: false, error: `File does not exist: ${filePath}` };
    }
    if (action === "write_file_content") {
      const filePath = String(payload.filePath ?? "");
      const content = String(payload.content ?? "");
      files[filePath] = content;
      writes.push({ filePath, content });
      return { ok: true, value: null };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...WINDOWS, host: { handlers: backend.handlers } });

  await app.waitFor("Library");
  if (!app.shows("library-tab-assistants")) await app.press("Library");
  await app.press("library-tab-assistants");
  await app.waitFor("assistant-card-asst-1");
  await app.press("assistant-card-asst-1");
  await app.press("assistant-tab-persona");
  await app.waitFor("persona-editor-input");

  await app.type("persona-editor-input", " tuned");
  await app.keyboard.press("ctrl+s");
  await app.waitUntil(() => writes.some(entry => entry.filePath === personaPath));
  expect(writes[writes.length - 1]?.content).toContain("tuned");
});

for (const platform of ["macos", "windows", "linux", "web"] as const) {
  test(`${platform}: a saved arrow shortcut yields to the explorer input and still works outside it`, async () => {
    const backend = createBackend({ configs: {
      "app.keybindings": { __version__: 1, overrides: { "search.global": { key: "left" } } },
    } });
    const app = await open("../App.tsx", { width: 1280, height: 820, platform, host: { handlers: backend.handlers } });
    await openToolScene(app, "files");
    await app.type("file-search", ".mp4");
    await app.keyboard.press("left");
    expect(app.shows("global-search-dialog")).toBe(false);

    await app.keyboard.press("tab");
    await app.keyboard.press("left");
    await app.waitFor("global-search-dialog");
  });
}

test("mounted RichEditor composer and visual Markdown editor react to live shortcut changes", async () => {
  const mdPath = "/repo/LIVE.md";
  const { backend, writes } = filesBackend({ [mdPath]: "# Live\n\nBody.\n" });
  const base = backend.handlers["openbitfun.invoke"];
  let keybindings: Record<string, unknown> = { __version__: 1, overrides: {} };
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = (data ?? {}) as { action?: string; request?: { path?: string } };
    if (action === "get_config" && request?.path === "app.keybindings") {
      return { ok: true, value: keybindings };
    }
    return base(data);
  };

  const app = await open("../App.tsx", { ...MACOS, host: { handlers: backend.handlers } });
  // 1. Mount and focus PromptReferenceEditor (<RichEditor>) in the composer.
  await app.waitFor("composer");
  await app.type("composer", "[$code-review] draft");
  await app.waitFor("composer-prompt-reference-skill-code-review");

  // Rebind `search.global` to Mod+P while the composer RichEditor stays mounted and focused.
  keybindings = {
    __version__: 1,
    overrides: {
      "search.global": { key: "p", ctrl: true },
      "file.save": { key: "s", ctrl: true, shift: true },
    },
  };
  await app.host.send("openbitfun.event", {
    event: "account://settings-applied",
    payload: { keys: ["app.keybindings"] },
  });

  await app.keyboard.press("mod+p");
  await app.waitFor("global-search-dialog");
  await app.keyboard.press("escape");
  await app.waitFor("global-search-dialog", { state: "gone" });

  // 2. Mount and focus visual MarkdownDocumentEditor (<RichEditor>), then rebind `file.save` live.
  await openToolScene(app, "files");
  await app.waitFor("LIVE.md");
  await app.press("LIVE.md");
  await app.waitFor("file-editor");
  await app.type("file-editor", " first");
  await app.keyboard.press("mod+shift+s");
  await app.waitUntil(() => writes.some(entry => entry.filePath === mdPath && entry.content?.includes("first")));

  // Rebind `file.save` back to Mod+J while the Markdown RichEditor stays mounted and focused.
  keybindings = {
    __version__: 1,
    overrides: {
      "file.save": { key: "j", ctrl: true, shift: true },
    },
  };
  await app.host.send("openbitfun.event", {
    event: "account://settings-applied",
    payload: { keys: ["app.keybindings"] },
  });
  await app.type("file-editor", " second");
  await app.keyboard.press("mod+shift+j");
  await app.waitUntil(() => writes.some(entry => entry.filePath === mdPath && entry.content?.includes("second")));
});
