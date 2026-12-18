// The owning device discovers repositories and validates their workspace-relative ids.
import { computed, signal } from "nsh";
import type { GitStatus, WorkspaceRecord } from "./api";
import { toolDeviceScopeKey, toolFleetRoute, toolWorkspace } from "./auxScope";
import { invokeCommand, listenEvent } from "./bridge";
import { GIT_STATUS_CHANGED_EVENT } from "./gitStatusLive";
import { isCommandUnavailable } from "./hostCommands";

export interface GitRepositoryEntry {
  id: string;
  label: string;
  path: string;
  worktree: boolean;
}

export interface GitCatalog {
  repositories: GitRepositoryEntry[];
  selectedId: string | null;
  revealPath?: string | null;
  incomplete: boolean;
}

interface RepositorySnapshot {
  revision?: number;
  status?: GitStatus | null;
  error?: string;
}

export const gitCatalog = signal<GitCatalog | null>(null);
export const currentRepository = signal<GitRepositoryEntry | null>(null);
export const groupedChanges = computed(() => !currentRepository() && (gitCatalog()?.repositories.length ?? 0) > 1);
export const repositorySnapshots = signal<Record<string, RepositorySnapshot>>({});
export const repositoryRoot = () => currentRepository()?.path ?? toolWorkspace()?.rootPath ?? "";

export function gitTarget(ws: WorkspaceRecord, repo = currentRepository()) {
  if (!repo && groupedChanges()) throw new Error("Select a Git repository");
  return {
    workspaceId: ws.id,
    repositoryPath: repo?.path ?? ws.rootPath,
    ...(repo && repo.id !== "." ? { repositoryId: repo.id } : {}),
  };
}

export async function readGitCatalog(
  ws: WorkspaceRecord, options: { refresh?: boolean; addPath?: string; selectedId?: string; filePath?: string },
): Promise<GitCatalog | null> {
  const command = "git_list_workspace_repositories";
  try {
    const result = await invokeCommand<GitCatalog>(command, { workspaceId: ws.id, ...options }, toolFleetRoute());
    return Array.isArray(result?.repositories) ? result : null;
  } catch (error) {
    if (isCommandUnavailable(error, command)) return null;
    throw error;
  }
}

// Use separate leases from the explorer's root status. A linked worktree
// shares its Git metadata with another checkout but has its own working tree.
export function watchRepositories(
  ws: WorkspaceRecord, entries: GitRepositoryEntry[], onStatus: (path: string, status: GitStatus) => void,
): () => void {
  const route = toolFleetRoute();
  const scope = toolDeviceScopeKey();
  const watcherId = "nsh-git-pane-" + Math.random().toString(36).slice(2);
  let disposed = false;
  const targets = new Map(entries.map(entry => [entry.path, { ...gitTarget(ws, entry), watcherId }]));
  const publish = (path: string, next: RepositorySnapshot) => {
    if (disposed || scope !== toolDeviceScopeKey() || ws.id !== toolWorkspace()?.id || !targets.has(path)) return;
    const previous = repositorySnapshots()[path];
    if (previous?.revision !== undefined && next.revision !== undefined && previous.revision > next.revision) return;
    repositorySnapshots.update(all => ({ ...all, [path]: next }));
    if (next.status) onStatus(path, next.status);
  };
  const release = (path: string) => {
    void invokeCommand("git_unwatch_status", targets.get(path)!, route).catch(() => {});
  };
  const start = async (path: string) => {
    try {
      const result = await invokeCommand<RepositorySnapshot>("git_watch_status", targets.get(path)!, route);
      if (disposed) release(path);
      else if (result) publish(path, result);
    } catch (error) {
      publish(path, { error: error instanceof Error ? error.message : String(error) });
    }
  };
  const stop = listenEvent<RepositorySnapshot & {workspaceId: string; repositoryPath: string}>(
    GIT_STATUS_CHANGED_EVENT, (event, meta) => {
      if (event?.workspaceId !== ws.id || (route?.target && meta.origin && route.target !== meta.origin)) return;
      publish(event.repositoryPath, event);
    });
  const restart = listenEvent("backend://events-dropped", (_, meta) => {
    if (route?.target && meta.origin && route.target !== meta.origin) return;
    repositorySnapshots.set({});
    for (const path of targets.keys()) void start(path);
  });
  for (const path of targets.keys()) void start(path);
  return () => {
    disposed = true;
    stop();
    restart();
    for (const path of targets.keys()) release(path);
  };
}
