import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openToolScene } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

test("Office documents preview as Markdown converted on the device that owns the workspace", async () => {
  const backend = createBackend({
    files: [
      { name: "report.docx", path: "/repo/report.docx", isDirectory: false },
      { name: "index.html", path: "/repo/index.html", isDirectory: false },
    ],
    fileContent: { "/repo/index.html": "<!doctype html><link rel=stylesheet href=style.css><h1>Site</h1>" },
  });
  const invoke = backend.handlers["openbitfun.invoke"];
  const seen: Array<{ action: string; request: Record<string, unknown> }> = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const action = args.action ?? "";
    if (action === "preview_document" || action.startsWith("html_preview_")) {
      seen.push({ action, request: args.request ?? {} });
    }
    if (action === "preview_document") {
      return {
        ok: true,
        value: { markdown: "# Quarterly report\n\n| Region | Sales |\n|---|---|\n| North | 42 |\n", truncated: true },
        transport: "dev",
      };
    }
    if (action === "html_preview_create") {
      return { ok: true, value: { url: "http://127.0.0.1:43210/t0k3n/index.html", sessionId: "s1" }, transport: "dev" };
    }
    if (action === "html_preview_release") return { ok: true, value: null, transport: "dev" };
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.waitFor("Explorer");

  // A Word file is converted on the workspace's device; the UI renders the Markdown.
  await app.press("report.docx");
  await app.waitFor("Quarterly report");
  await app.waitFor("North");
  await app.waitFor("Showing the beginning of a long document");
  expect(seen.find(call => call.action === "preview_document")?.request).toMatchObject({
    workspaceId: "workspace-1",
    path: "/repo/report.docx",
  });
  // A hosted page (no desktop gateway) keeps the script-free inline HTML preview.
  await app.press("index.html");
  await app.press("file-html-preview");
  await app.waitFor("file-html-view");
  expect(seen.some(call => call.action === "html_preview_create")).toBe(false);
});

/** The native desktop's in-process wire, answering from the harness's invoke handler. */
function overNativeWire(handlers: Record<string, (data: unknown) => unknown>): Record<string, (data: unknown) => unknown> {
  return {
    ...handlers,
    "openbitfun.wireReady": () => JSON.stringify({ version: "9.8.7", platform: "macos", dataDir: "/tmp/openbitfun-test" }),
    "openbitfun.wirePickDirectory": () => "null",
    "openbitfun.wireInvoke": (data: unknown) => {
      const { command, argsJson } = data as { command: string; argsJson: string };
      const args = JSON.parse(argsJson) as Record<string, unknown>;
      if (command === "host_shell_attach" || command === "host_shell_respond") return "null";
      const keys = Object.keys(args);
      const requestShape = keys.length === 0 || (keys.length === 1 && keys[0] === "request");
      const reply = handlers["openbitfun.invoke"](
        requestShape ? { action: command, request: args.request ?? null } : { action: command, raw: args },
      ) as { ok: boolean; value?: unknown; error?: string };
      if (!reply.ok) throw new Error(reply.error ?? `${command} failed`);
      return JSON.stringify(reply.value ?? null);
    },
  };
}

test("the desktop app previews HTML through its gateway, with the page's own CSS and scripts, and releases it", async () => {
  const backend = createBackend({
    files: [
      { name: "index.html", path: "/repo/index.html", isDirectory: false },
      { name: "README.md", path: "/repo/README.md", isDirectory: false },
    ],
    fileContent: {
      "/repo/index.html": "<!doctype html><link rel=stylesheet href=style.css><h1>Site</h1>",
      "/repo/README.md": "# Readme",
    },
  });
  const invoke = backend.handlers["openbitfun.invoke"];
  const seen: Array<{ action: string; request: Record<string, unknown> }> = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const action = args.action ?? "";
    if (action === "html_preview_create") {
      seen.push({ action, request: args.request ?? {} });
      return { ok: true, value: { url: "http://127.0.0.1:43210/t0k3n/index.html", sessionId: "s1" }, transport: "dev" };
    }
    if (action === "html_preview_release") {
      seen.push({ action, request: args.request ?? {} });
      return { ok: true, value: null, transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("./fixtures/nativeApp.tsx", { ...DESKTOP, host: { handlers: overNativeWire(backend.handlers) } });
  await app.waitFor("global-search-trigger");
  await openToolScene(app, "files");
  await app.waitFor("Explorer");

  await app.press("index.html");
  await app.press("file-html-preview");
  await app.waitFor("file-html-view");
  expect(seen.find(call => call.action === "html_preview_create")?.request).toMatchObject({
    filePath: "/repo/index.html",
    workspaceId: "workspace-1",
  });

  // Leaving the page releases its gateway session.
  await app.press("README.md");
  await app.waitUntil(() => seen.some(call => call.action === "html_preview_release"));
  expect(seen.find(call => call.action === "html_preview_release")?.request).toMatchObject({ sessionId: "s1" });
});

test("a browser opens media, archive entries and editable tables on the CLI peer that owns an SSH workspace", async () => {
  const files = ["clip.MP4", "voice.M4A", "empty.wav", "large.opus", "package.TAR.GZ", "data.tsv", "Cargo.lock"];
  const backend = createBackend({
    files: files.map(name => ({ name, path: `/repo/${name}`, isDirectory: false,
      ...(name === "large.opus" ? { size: 48 * 1024 * 1024 } : {}) })),
    fileContent: { "/repo/clip.MP4": "AAAA", "/repo/voice.M4A": "AAAA", "/repo/empty.wav": "",
      "/repo/data.tsv": "region\tcount\nNorth\t42", "/repo/Cargo.lock": "version = 4" },
  });
  const invoke = backend.handlers["openbitfun.invoke"];
  const previews: Array<Record<string, unknown>> = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "preview_document") {
      const request = args.request!;
      previews.push(request);
      return { ok: true, value: request.path === "/repo/data.tsv"
        ? { rows: [["Region", "Count"], ["North", "42"]], columnCount: 2, truncated: false }
        : { entries: ["docs/notes.txt", "../literal-name"], truncated: true } };
    }
    return invoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: {
      revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("entry", "Entry", [], { isClientDevice: true }),
        fleetDeviceRow("owner", "Builder", [{
          workspaceId: "ws-ssh", name: "SSH workspace", kind: "remote_ssh", rootPath: "/repo",
          sessions: [fleetSessionRow("owner", "ws-ssh", "s-media", "Media session")],
        }], { hostKind: "cli", state: "online" }),
      ],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-media");
  await openToolScene(app, "files");
  await app.press("clip.MP4");
  await app.waitFor("file-video-player");
  await app.press("voice.M4A");
  await app.waitFor("file-audio-player");
  await app.press("large.opus");
  await app.waitFor("48 MB is too large to preview here: open it in an external app.");
  await app.press("empty.wav");
  await app.waitFor("This media file is empty.");
  const reads = backend.calls.filter(call => call.action === "read_file_content").map(call => call.request);
  expect(reads).toContainEqual({ workspaceId: "ws-ssh", filePath: "/repo/voice.M4A", encoding: "base64" });
  expect(reads.some(request => (request as { filePath: string }).filePath === "/repo/large.opus")).toBe(false);

  await app.press("package.TAR.GZ");
  await app.waitFor("docs/notes.txt");
  await app.waitFor("Showing the beginning of the archive directory.");
  await app.press("data.tsv");
  await app.waitFor("file-editor");
  await app.type("file-editor", "Draft");
  const draft = app.value("file-editor");
  await app.press("file-table-preview");
  await app.waitFor("file-table-grid");
  await app.waitFor("The preview shows the saved file; save to see your edits");
  expect(previews).toEqual([
    { workspaceId: "ws-ssh", path: "/repo/package.TAR.GZ" },
    { workspaceId: "ws-ssh", path: "/repo/data.tsv" },
  ]);
  await app.press("file-table-source");
  await app.waitFor("file-editor");
  expect(app.value("file-editor")).toBe(draft);
  const calls = host.fleetCalls.filter(call => ["preview_document", "get_file_metadata", "read_file_content"].includes(call.command));
  expect(calls.length).toBeGreaterThan(3);
  expect(calls.every(call => call.target === "owner")).toBe(true);
  expect(host.pageHostCalls).toHaveLength(0);
  await app.press("Cargo.lock");
  await app.waitFor("file-editor");
  expect(backend.calls.some(call => call.action === "read_file_content" &&
    (call.request as { filePath?: string }).filePath === "/repo/Cargo.lock")).toBe(true);
});

test("an older runtime keeps CSV source usable and reports unavailable archive previews", async () => {
  const backend = createBackend({
    files: ["items.csv", "items.zip"].map(name => ({ name, path: `/repo/${name}`, isDirectory: false })),
    fileContent: { "/repo/items.csv": "item,count\npen,2" },
  });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: { path?: string } };
    if (args.action === "preview_document") {
      return { ok: false, error: `No document preview for '${args.request?.path}'` };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.press("items.csv");
  await app.waitFor("file-editor");
  await app.type("file-editor", "pencil");
  const draft = app.value("file-editor");
  await app.press("file-table-preview");
  await app.waitFor("This workspace cannot preview the table.");
  await app.press("file-table-source");
  await app.waitFor("file-editor");
  expect(app.value("file-editor")).toBe(draft);
  await app.press("items.zip");
  await app.waitFor("Binary file: no preview for this format.");
});

for (const platform of ["windows", "linux"] as const) {
  test(`${platform} opens workspace media directly in the embedded system player`, async () => {
    const backend = createBackend({
      files: ["demo.MP4", "voice.mp3"].map(name => ({ name, path: `/repo/${name}`, isDirectory: false })),
      fileContent: { "/repo/demo.MP4": "AAAA", "/repo/voice.mp3": "AAAA" },
    });
    const app = await open("../App.tsx", { ...DESKTOP, platform, host: { handlers: backend.handlers } });
    await openToolScene(app, "files");
    for (const [name, label] of [["demo.MP4", "file-video-player"], ["voice.mp3", "file-audio-player"]]) {
      await app.press(name);
      await app.waitFor(label);
      expect(app.shows("id:file-media-webview")).toBe(true);
    }
  });
}
