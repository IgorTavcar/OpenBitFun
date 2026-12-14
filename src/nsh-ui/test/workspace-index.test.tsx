import { expect, open, test } from "nsh/test";
import { createBackend, openToolScene } from "./support";

const ready = { repoStatus: { phase: "ready", snapshotKey: "snapshot" } };
const building = {
  repoStatus: { phase: "building" },
  activeTask: { state: "running", phase: "processing", processed: 240, total: 2000 },
};
const missing = { repoStatus: { phase: "needs_index" } };

async function launch(initial: object, enabled = true, remote = false) {
  const backend = createBackend({
    configs: { "app.ai_experience": { enable_workspace_search: enabled, workspace_search_budget_gib: 2 } },
    currentWorkspaceId: remote ? "workspace-2" : "workspace-1",
  });
  const invoke = backend.handlers["openbitfun.invoke"];
  const calls: Array<{ action: string; workspaceId: string; includeStorage?: boolean }> = [];
  let status = initial;
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { workspaceId: string; includeStorage?: boolean } };
    if (!["search_get_repo_status", "search_build_index", "search_rebuild_index", "search_clear_index"].includes(action)) {
      return invoke(data);
    }
    calls.push({ action, ...request });
    if (action === "search_clear_index") status = missing;
    if (action === "search_build_index" || action === "search_rebuild_index") status = building;
    const storage = request.includeStorage
      ? { workspaceBytes: status === missing ? 0 : 1024, totalBytes: 4096, budgetBytes: 2 ** 31 }
      : undefined;
    return { ok: true, value: { ...status, storage }, transport: "dev" };
  };
  const app = await open("../App.tsx", { width: 1440, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  const settings = async () => {
    await app.press("Settings");
    await app.press("nav-settings-page-workspace");
  };
  return { app, settings, calls, backend, update: (value: object) => { status = value; } };
}

test("Files follows the active index task without measuring storage", async () => {
  const { app, calls, update } = await launch({ ...missing, autoIndexQueued: true });
  await openToolScene(app, "files");
  await app.waitFor("Index queued");
  update(building);
  await app.waitFor("Indexing · 240 / 2,000");
  update(ready);
  await app.waitFor("Index ready");
  expect(calls.every(call => call.workspaceId === "workspace-1" && !call.includeStorage)).toBe(true);
});

test("Files does not query or open an index when disabled", async () => {
  const { app, calls } = await launch(ready, false);
  await openToolScene(app, "files");
  await app.waitFor("file-search");
  expect(calls.length).toBe(0);
});

test("Settings builds below the threshold, rebuilds, and confirms clearing only this workspace", async () => {
  const { app, calls, settings, update, backend } = await launch({
    ...missing, autoIndex: { decision: "belowThreshold", indexableFiles: 75, threshold: 2000 },
  });
  await settings();
  await app.waitFor("75 files · Auto-indexing starts at 2,000");
  await app.waitFor("This workspace uses 1.0 KB · Total 4.0 KB / 2 GiB");
  await app.press("workspace-index-build");
  await app.waitFor("Indexing · 240 / 2,000");
  expect(calls.some(call => call.action === "search_build_index")).toBe(true);
  update(ready);
  await app.waitFor("Index ready");
  await app.press("workspace-index-build");
  expect(calls.some(call => call.action === "search_rebuild_index")).toBe(true);
  update(ready);
  await app.waitFor("Index ready");
  await app.press("workspace-index-clear");
  expect(calls.some(call => call.action === "search_clear_index")).toBe(false);
  await app.press("Cancel");
  await app.press("workspace-index-clear");
  await app.press("Clear index");
  await app.waitFor("No index");
  expect(calls.filter(call => call.action === "search_clear_index").length).toBe(1);
  expect(calls.every(call => call.workspaceId === "workspace-1")).toBe(true);
  expect(app.shows("workspace-index-clear")).toBe(false);
  await app.press("workspace-search-budget-increase");
  await app.waitUntil(() => backend.settingsWrites.some(entry =>
    entry.path === "app.ai_experience.workspace_search_budget_gib" && entry.value === 3));
});

test("Settings reports an automatic build failure and accepts a successful retry", async () => {
  const { app, settings, update } = await launch({ ...missing, autoIndex: { decision: "failed", reason: "disk full" } });
  await settings();
  await app.waitFor("Indexing failed");
  await app.press("workspace-index-build");
  update({ ...ready, autoIndex: { decision: "failed", reason: "disk full" } });
  await app.waitFor("Index ready");
  expect(app.shows("Indexing failed")).toBe(false);
});

test("SSH indexes never request local storage and do not offer clearing", async () => {
  const { app, calls, settings } = await launch(ready, true, true);
  await settings();
  await app.waitFor("Index ready");
  expect(calls.every(call => call.workspaceId === "workspace-2" && !call.includeStorage)).toBe(true);
  expect(app.shows("workspace-index-clear")).toBe(false);
});

test("a delayed status from another workspace cannot overwrite the selected one", async () => {
  const app = await open("./fixtures/workspaceIndexApp.tsx", { width: 600, height: 420, platform: "macos" });
  await app.waitFor("Checking index…");
  await app.press("Switch workspace");
  await app.waitFor("Index ready");
  await app.press("Finish old request");
  await app.wait(50);
  expect(app.shows("Index ready")).toBe(true);
  expect(app.shows("Indexing")).toBe(false);
});
