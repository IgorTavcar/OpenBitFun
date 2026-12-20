import { expect, open, test } from "nsh/test";
import { createBackend, openToolScene, openSession, openSessionToolTab } from "./support";

function repositories(ids: string[], selectedId: string | null = null) {
  const backend = createBackend({
    files: [{ name: "same.ts", path: "/repo/b/same.ts", isDirectory: false }],
    fileContent: { "/repo/b/same.ts": "const file = true;" },
  });
  const calls: { action: string; request: Record<string, unknown> }[] = [];
  const base = backend.handlers["openbitfun.invoke"];
  const staged = new Set<string>();
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request, raw } = data as { action: string; request?: Record<string, unknown>; raw?: Record<string, unknown> };
    const req = request ?? raw ?? {};
    const answer = (value: unknown) => ({ ok: true, value, transport: "dev" });
    if (action.startsWith("git_") || action.startsWith("review_platform_")) calls.push({ action, request: req });
    const id = String(req.repositoryId ?? ".");
    const file = { path: "same.ts", status: "M" };
    const status = () => ({
      current_branch: "topic-" + id, staged: staged.has(id) ? [file] : [],
      unstaged: staged.has(id) ? [] : [{ path: "other.ts", status: "M" }, file],
      untracked: [], conflicts: [], changed_file_count: staged.has(id) ? 1 : 2, ahead: 0, behind: 0,
    });
    switch (action) {
      case "git_list_workspace_repositories":
        if (req.addPath) ids.push(String(req.addPath));
        return answer({
          repositories: ids.map(name => ({ id: name, path: name === "." ? "/repo" : "/repo/" + name, label: name, worktree: false })),
          selectedId: req.addPath ?? (req.filePath ? "b" : ids.includes(String(req.selectedId)) ? req.selectedId : ids.length === 1 ? ids[0] : selectedId), revealPath: req.filePath ? "same.ts" : null,
        });
      case "git_is_repository": return answer(id !== "." || ids.includes("."));
      case "git_get_repository_trust": return answer({ state: "trusted" });
      case "git_watch_status": return answer({ status: status(), revision: 1, mode: "watch" });
      case "git_unwatch_status": return answer(true);
      case "git_get_status": return answer(status());
      case "git_get_diff": return answer("diff --git a/same.ts b/same.ts\n--- a/same.ts\n+++ b/same.ts\n@@ -1 +1 @@\n-old\n+" + id);
      case "git_add_files": staged.add(id); return answer({ success: true });
      case "git_reset_files": staged.delete(id); return answer({ success: true });
      case "git_discard_files": return answer({ success: true });
      case "git_get_branches": case "git_get_commits": case "git_list_worktrees": return answer([]);
      case "git_get_graph": return answer({ nodes: [] });
      default: return base(data);
    }
  };
  return { handlers: backend.handlers, calls, requests: (name: string) => calls.filter(c => c.action === name).map(c => c.request) };
}

const desktop = { width: 1440, height: 900, platform: "windows" as const };

test("the inspector groups identical filenames and routes stage, reset, discard and diff to the chosen checkout", async () => {
  const host = repositories(["a", "b"]);
  const app = await open("../App.tsx", { ...desktop, host: { handlers: host.handlers } });
  await openSession(app, "NSH skeleton");
  await openSessionToolTab(app, "git");
  await app.waitFor("git-change-b-unstaged-same.ts");
  expect(app.shows("git-change-a-unstaged-same.ts")).toBe(true);
  expect(app.shows("git-commit")).toBe(false);
  expect(app.shows("git-push")).toBe(false);
  await app.press("git-toggle-b-unstaged-same.ts");
  await app.waitFor("git-change-b-staged-same.ts");
  expect(host.requests("git_add_files")[0]).toMatchObject({ repositoryId: "b", repositoryPath: "/repo/b", params: { files: ["same.ts"] } });
  expect(app.shows("git-change-a-unstaged-same.ts")).toBe(true);
  await app.press("git-toggle-b-staged-same.ts");
  await app.waitFor("git-change-b-unstaged-same.ts");
  expect(host.requests("git_reset_files")[0]).toMatchObject({ repositoryId: "b" });
  await app.press("git-discard-a-unstaged-same.ts");
  await app.waitFor("Discard");
  await app.press("Discard");
  expect(host.requests("git_discard_files")[0]).toMatchObject({ repositoryId: "a", files: ["same.ts"] });
  await app.press("git-change-b-unstaged-same.ts");
  await app.waitFor("git-push");
  expect(host.requests("git_get_diff")[0]).toMatchObject({ repositoryId: "b", params: { files: ["same.ts"] } });
  expect(host.requests("git_get_branches")[0]).toMatchObject({ repositoryId: "b" });
  await app.press("git-repository-switcher");
  await app.press("role:listbox >> label:All repositories");
  await app.waitFor("git-change-a-unstaged-same.ts");
});

test("a single child repository opens directly and a manual relative path selects its own repository", async () => {
  const host = repositories(["a"], "a");
  const app = await open("../App.tsx", { ...desktop, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-unstaged-same.ts");
  expect(host.requests("git_is_repository")[0]).toMatchObject({ repositoryId: "a", repositoryPath: "/repo/a" });
  await app.press("git-add-repository");
  await app.type("git-repository-path", "lib/deep");
  await app.press("git-add-repository-submit");
  await app.waitUntil(() => host.requests("git_get_status").some(req => req.repositoryId === "lib/deep"));
  expect(host.requests("git_list_workspace_repositories").some(req => req.addPath === "lib/deep")).toBe(true);
});

test("opening changes from the file inspector reveals the owning repository and its relative diff", async () => {
  const host = repositories(["a", "b"]);
  const app = await open("../App.tsx", { ...desktop, host: { handlers: host.handlers } });
  await openSession(app, "NSH skeleton");
  await openSessionToolTab(app, "files");
  await app.waitFor("same.ts");
  await app.press("same.ts");
  await app.waitFor("file-editor");
  await openSessionToolTab(app, "git");
  await app.waitFor("git-push");
  expect(host.requests("git_list_workspace_repositories").some(req => req.filePath === "/repo/b/same.ts")).toBe(true);
  expect(host.requests("git_get_diff")[0]).toMatchObject({ repositoryId: "b", params: { files: ["same.ts"] } });
});

test("draft messages and live status stay with their checkout when a sibling is removed", async () => {
  const ids = ["a", "b"];
  const host = repositories(ids);
  const app = await open("../App.tsx", { ...desktop, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-repository-a");
  await app.press("git-repository-a");
  const message = "label:git-commit-message";
  await app.waitFor(message);
  await app.type(message, "Changes in A");
  await app.press("git-repository-switcher");
  await app.press("role:listbox >> label:b");
  await app.waitFor("git-unstaged-same.ts");
  expect(app.value(message)).toBe("");
  await app.type(message, "Changes in B");
  await app.press("git-repository-switcher");
  await app.press("role:listbox >> label:a");
  await app.waitFor("git-unstaged-same.ts");
  expect(app.value(message)).toBe("Changes in A");
  ids.pop();
  await app.host.send("openbitfun.event", {
    event: "file-system-changed", payload: [{ path: "/repo/b", kind: "remove" }],
  });
  await app.waitUntil(() => host.requests("git_list_workspace_repositories").some(req => req.refresh === true));
  expect(app.value(message)).toBe("Changes in A");
});

test("a workspace that is a repository keeps its normal controls and can add a deeper checkout", async () => {
  const host = repositories(["."], ".");
  const app = await open("../App.tsx", { ...desktop, host: { handlers: host.handlers } });
  await openSession(app, "NSH skeleton");
  await openSessionToolTab(app, "git");
  await app.waitFor("git-unstaged-same.ts");
  expect(app.shows("git-repository-switcher")).toBe(false);
  expect(host.requests("git_get_status")[0].repositoryId).toBe(undefined);
  await app.press("git-add-repository");
  await app.type("git-repository-path", "deeper");
  await app.press("git-add-repository-submit");
  await app.waitFor("git-repository-switcher");
  await app.waitUntil(() => host.requests("git_get_status").some(req => req.repositoryId === "deeper"));
});

test("grouped status events match the checkout path and reject stale revisions", async () => {
  const host = repositories(["a", "b"]);
  const app = await open("../App.tsx", { ...desktop, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-change-b-unstaged-same.ts");
  const publish = (revision: number, path: string) => app.host.send("openbitfun.event", {
    event: "git://status-changed", payload: {
      workspaceId: "workspace-1", repositoryPath: "/repo/b", revision,
      status: { current_branch: "topic-b", staged: [], unstaged: [], untracked: [path], conflicts: [], changed_file_count: 1 },
    },
  });
  await publish(3, "fresh.ts");
  await app.waitFor("git-change-b-untracked-fresh.ts");
  await publish(2, "stale.ts");
  expect(app.shows("git-change-b-untracked-fresh.ts")).toBe(true);
  expect(app.shows("git-change-a-unstaged-same.ts")).toBe(true);
  expect(app.shows("git-change-b-unstaged-same.ts")).toBe(false);
});
