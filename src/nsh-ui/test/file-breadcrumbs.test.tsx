import { expect, open, test } from "nsh/test";
import { createBackend, openToolScene } from "./support";

const file = (path: string) => ({ path, name: path.slice(path.lastIndexOf("/") + 1), isDirectory: false });
const crumb = (path: string) => `id:file-crumb-${path}`;
const option = (name: string) => `role:option[${name}]`;

test("file breadcrumbs browse directories and siblings with the explorer hidden", async () => {
  const directory = "/repo/design";
  const backend = createBackend({ files: [
    file("/repo/notes.txt"), { ...file(directory), isDirectory: true, children: [
      file(directory + "/light.txt"), file(directory + "/dark.txt"),
      { ...file(directory + "/empty"), isDirectory: true },
    ] },
  ] });
  const app = await open("../App.tsx", { width: 1440, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.setViewport(560, 900);
  await app.press("notes.txt");
  await app.waitFor("files-stack-back");
  await app.press(crumb("/repo"));
  await app.press(option("design"));
  await app.press(option("light.txt"));
  await app.waitFor("file-tab-light.txt");
  await app.press(crumb(directory + "/light.txt"));
  await app.waitFor(option("dark.txt"));
  await app.keyboard.press("d");
  await app.keyboard.press("enter");
  await app.waitFor("file-tab-dark.txt");
  await app.press(crumb(directory));
  await app.press(option("empty"));
  await app.waitFor("This folder is empty.");
  await app.press("Parent directory");
  await app.waitFor(option("light.txt"));
  await app.keyboard.press("escape");
  await app.waitFor("role:listbox", { state: "gone" });
  expect(app.shows("file-tab-dark.txt")).toBe(true);
});

test("a long filename stays clickable beside Copy path when only the filename and fold fit", async () => {
  const long = file("/repo/" + "工作区界面".repeat(12) + "-preview.txt");
  const backend = createBackend({ files: [long, file("/repo/next.txt")] });
  const app = await open("../App.tsx", { width: 1440, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.setViewport(350, 800);
  await app.press(long.name);
  await app.waitFor("id:file-crumb-overflow");
  const filename = app.layout(crumb(long.path))!;
  expect(filename.width).toBeGreaterThan(50);
  expect(filename.x + filename.width).toBeLessThanOrEqual(app.layout("file-copy-path")!.x);
  await app.press(crumb(long.path));
  await app.press(option("next.txt"));
  await app.waitFor("file-tab-next.txt");
});

test("long breadcrumbs fold to the pane width and open hidden POSIX directories on the workspace host", async () => {
  const names = ["design-references", "季度讨论", "desktop-assets", "folder\\literal", "review-images"];
  const paths = names.map((_, index) => "/repo/" + names.slice(0, index + 1).join("/"));
  const leaf = file(paths[paths.length - 1] + "/search-dark.txt");
  let children: Array<{ name: string; path: string; isDirectory: boolean; children?: unknown[] }> = [leaf];
  for (let i = names.length - 1; i >= 0; i--) {
    children = [{ name: names[i], path: paths[i], isDirectory: true, children }];
  }
  const backend = createBackend({
    openedWorkspaces: [{ id: "workspace-1", name: "remote", rootPath: "/repo", workspaceKind: "remote_ssh" }],
    files: [file("/repo/start.txt"), ...children],
  });
  const app = await open("../App.tsx", { width: 1600, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.press("start.txt");
  await app.press(crumb("/repo"));
  for (const name of names) await app.press(option(name));
  await app.press(option(leaf.name));
  await app.waitFor(crumb(leaf.path));
  expect(app.shows("id:file-crumb-overflow")).toBe(false);

  await app.setViewport(380, 850);
  await app.waitFor("id:file-crumb-overflow");
  expect(app.layout(crumb(leaf.path))!.x + app.layout(crumb(leaf.path))!.width)
    .toBeLessThanOrEqual(app.layout("file-copy-path")!.x);
  await app.press("id:file-crumb-overflow");
  await app.press(option(names[0]));
  await app.waitFor(option(names[1]));
  expect(backend.calls.filter(call => call.action === "explorer_get_children").at(-1)?.request)
    .toMatchObject({ workspaceId: "workspace-1", path: paths[0] });
  await app.keyboard.press("escape");
  await app.setViewport(1600, 900);
  await app.waitFor(crumb(paths[0]));
  expect(app.shows("id:file-crumb-overflow")).toBe(false);
  await app.press(crumb(paths[3]));
  await app.waitFor(option(names[4]));
  expect(backend.calls.filter(call => call.action === "explorer_get_children").at(-1)?.request)
    .toMatchObject({ workspaceId: "workspace-1", path: paths[3] });
});
