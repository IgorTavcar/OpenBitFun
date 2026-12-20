import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { getConfig, type WorkspaceRecord } from "../api";
import { fleetActive, invokeCommand } from "../bridge";
import { formatBytes, formatCount } from "../format";
import { localizeHostError, tr } from "../i18n";
import { isRemoteWorkspace } from "../shared/workspaceUtils";
import { palette, space, textStyle } from "../theme";
import { Button, ConfigRow, InlineConfirmBar, StatusDot, type StatusDotKind } from "./primitives";

interface IndexStatus {
  repoStatus: {
    phase: "preparing" | "needs_index" | "building" | "ready" | "tracking_changes" | "refreshing" | "limited";
    snapshotKey?: string | null;
    activeTaskId?: string | null;
    baseAdvanceInProgress?: boolean;
    workspaceProbePending?: boolean;
    lastError?: string | null;
    lastMaintenanceError?: string | null;
  };
  activeTask?: {
    state: "queued" | "running" | "completed" | "failed" | "cancelled";
    phase?: "discovering" | "processing" | "persisting" | "finalizing" | "refreshing" | null;
    processed: number;
    total?: number | null;
    error?: string | null;
  } | null;
  autoIndex?: {
    decision: "pending" | "eligible" | "belowThreshold" | "unsupported" | "failed";
    threshold: number;
    indexableFiles?: number;
    reason?: string;
  };
  autoIndexQueued?: boolean;
  storage?: { workspaceBytes: number; totalBytes: number; budgetBytes: number };
}

function describe(status: IndexStatus) {
  const { repoStatus: repo, activeTask: task, autoIndex: policy } = status;
  const state = (kind: StatusDotKind, label: string, error?: string | null) =>
    ({ kind, label, busy: kind === "accent", error });
  if (task?.state === "queued") return state("accent", tr("index.queued"));
  if (task?.state === "failed") return state("danger", tr("index.failed"), task.error);
  if (task?.state === "running" || repo.activeTaskId || repo.phase === "building" ||
      repo.phase === "refreshing" || repo.baseAdvanceInProgress) {
    const label = task?.phase === "discovering" ? tr("index.discovering")
      : task?.phase === "persisting" ? tr("index.persisting")
      : task?.phase === "finalizing" ? tr("index.finalizing")
      : task?.phase === "refreshing" || repo.snapshotKey ? tr("index.refreshing") : tr("index.building");
    const progress = task?.total ? " · " + formatCount(task.processed) + " / " + formatCount(task.total)
      : task?.processed ? " · " + formatCount(task.processed) : "";
    return state("accent", label + progress);
  }
  if (status.autoIndexQueued) return state("accent", tr("index.queued"));
  if (repo.workspaceProbePending || repo.phase === "preparing") return state("accent", tr("index.checking"));
  if (!repo.snapshotKey && policy?.decision === "failed") return state("danger", tr("index.failed"), policy.reason);
  if (repo.phase === "limited" || repo.lastError || repo.lastMaintenanceError) {
    return state("warning", tr("index.limited"), repo.lastError || repo.lastMaintenanceError);
  }
  if (repo.snapshotKey && (repo.phase === "ready" || repo.phase === "tracking_changes")) {
    return state("success", tr("index.ready"));
  }
  if (policy?.decision === "belowThreshold" && policy.indexableFiles != null) {
    return state("muted", tr("index.threshold", {
      count: formatCount(policy.indexableFiles), threshold: formatCount(policy.threshold),
    }));
  }
  if (policy?.decision === "unsupported") return state("muted", tr("index.unsupported"), policy.reason);
  return state("muted", tr("index.missing"));
}

type Action = "search_build_index" | "search_rebuild_index" | "search_clear_index";

export function WorkspaceIndexStatus(props: {
  workspace: WorkspaceRecord | null;
  deviceId: string;
  manage?: boolean;
  budget?: unknown;
}) {
  const status = signal<IndexStatus | null>(null);
  const visible = signal(false);
  const pending = signal(false);
  const confirming = signal(false);
  const failure = signal("");
  const unsupported = signal(false);
  const details = computed(() => {
    const current = status();
    return current ? describe(current) : null;
  });
  const workspaceName = () => props.workspace?.name || props.workspace?.rootPath || "";
  const remote = () => isRemoteWorkspace(props.workspace);
  const summary = () => unsupported() ? tr("index.unsupported")
    : details()?.label ?? (failure() ? tr("index.unavailable") : tr("index.checking"));
  const reason = () => failure() || details()?.error || "";
  const locked = () => pending() || details()?.busy === true;
  const canClear = () => !remote() && !!status()?.storage && !!(status()?.repoStatus.snapshotKey || status()?.storage?.workspaceBytes);
  let run: (action?: Action) => void = () => {};

  // A device or workspace change invalidates both outstanding reads and confirmations.
  const scope = computed(() => JSON.stringify([props.deviceId, props.workspace?.id, remote(), fleetActive(), props.budget]));
  effect(() => {
    scope();
    untracked(() => {
      visible.set(false);
      status.set(null);
      confirming.set(false);
      pending.set(false);
      failure.set("");
      unsupported.set(false);
    });
    const workspaceId = untracked(() => props.workspace?.id);
    if (!workspaceId) return;
    const device = untracked(() => props.deviceId);
    const route = fleetActive() && device ? { target: device, requireFleet: true } : undefined;
    const ssh = untracked(remote);
    const storage = !!props.manage && !ssh;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    let generation = 0;
    cleanup(() => {
      expired = true;
      clearTimeout(timer);
      run = () => {};
    });

    async function refresh(measure: boolean, action?: Action) {
      clearTimeout(timer);
      const request = ++generation;
      const stale = () => expired || request !== generation;
      if (measure || action) pending.set(true);
      failure.set("");
      let busy = false;
      try {
        if (action) {
          await invokeCommand(action, { workspaceId }, route);
          if (stale()) return;
        }
        const next = await invokeCommand<IndexStatus>("search_get_repo_status", {
          workspaceId, ...(measure && storage ? { includeStorage: true } : {}),
        }, route);
        if (stale()) return;
        unsupported.set(false);
        const previous = status();
        busy = describe(next).busy;
        if (!measure && storage && previous) {
          if ((!busy && describe(previous).busy) || previous.repoStatus.snapshotKey !== next.repoStatus.snapshotKey) {
            return void refresh(true);
          }
          next.storage = previous.storage;
        }
        status.set(next);
        if (busy || !canClear()) confirming.set(false);
      } catch (error) {
        if (stale()) return;
        if (!action) status.set(null);
        confirming.set(false);
        if (String(error).includes("requires a Git worktree")) {
          unsupported.set(true);
          return;
        }
        if (/workspace search is disabled/i.test(String(error))) {
          visible.set(false);
          return;
        }
        failure.set(localizeHostError(error));
      } finally {
        if (!stale()) pending.set(false);
      }
      // SSH status launches a worker. Avoid waking it on an idle workspace.
      if (!stale() && (busy || !ssh)) {
        timer = setTimeout(() => void refresh(false), busy ? (ssh ? 5000 : 1000) : 30000);
      }
    }

    run = action => {
      if (pending() || (action && locked())) return;
      if (action === "search_clear_index" && (!confirming() || !canClear())) return;
      confirming.set(false);
      void refresh(true, action);
    };
    untracked(async () => {
      if (!props.manage) {
        const enabled = await getConfig("app.ai_experience.enable_workspace_search", true, route).catch(() => false);
        if (expired || enabled !== true) return;
      }
      visible.set(true);
      void refresh(true);
    });
  });

  function Indicator() {
    return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1 }}>
      <StatusDot kind={details()?.kind ?? (failure() ? "warning" : "muted")} pulse={details()?.busy} />
      <Text style={textStyle("caption", { color: palette().textMuted, tabular: true })}>{summary()}</Text>
    </View>;
  }

  if (!props.manage) return <If when={visible()}><Indicator /></If>;
  return <If when={visible()}>
    <ConfigRow label={workspaceName()} stacked topDivider>
      <View style={{ gap: space.sm }}>
        <Indicator />
        <If when={reason()}>
          <Text style={textStyle("caption", { color: palette().danger })}>{reason()}</Text>
        </If>
        <If when={status()?.storage}>
          {usage => <Text style={textStyle("caption", { color: palette().textMuted, tabular: true })}>
            {tr("index.storage", {
              size: formatBytes(usage().workspaceBytes), total: formatBytes(usage().totalBytes),
              budget: usage().budgetBytes / (1024 ** 3),
            })}
          </Text>}
        </If>
        <If when={confirming()} else={
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            <If when={status() && status()?.autoIndex?.decision !== "unsupported"}>
              <Button size="sm" variant="secondary" accessibilityLabel="workspace-index-build"
                label={tr(status()?.repoStatus.snapshotKey ? "index.rebuild" : "index.build")} disabled={locked()}
                onPress={() => run(status()?.repoStatus.snapshotKey ? "search_rebuild_index" : "search_build_index")} />
            </If>
            <If when={canClear()}>
              <Button size="sm" variant="ghost" accessibilityLabel="workspace-index-clear"
                label={tr("index.clear")} disabled={locked()} onPress={() => confirming.set(true)} />
            </If>
            <Button size="sm" variant="ghost" accessibilityLabel="workspace-index-refresh"
              label={tr("common.refresh")} disabled={pending()} onPress={() => run()} />
          </View>
        }>
          <InlineConfirmBar danger message={tr("index.confirmClear", { name: workspaceName() })}
            confirmLabel={tr("index.clear")} onConfirm={() => run("search_clear_index")} onCancel={() => confirming.set(false)} />
        </If>
      </View>
    </ConfigRow>
  </If>;
}
