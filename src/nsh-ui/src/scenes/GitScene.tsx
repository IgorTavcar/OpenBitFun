import { ToolPaneHeader } from "../ui/toolPane";
import { Canvas, cleanup, Clipboard, computed, effect, List, Scroll, signal, Text, untracked, View, type JSX, type ViewRef } from "nsh";
import { ensureWorkspaceWatch, openFileAt } from "../fileStore";
import { isRemoteWorkspace as isRemoteWorkspaceRecord, joinWorkspacePath } from "../shared/workspaceUtils";
import { DiffView, type DiffStats } from "nsh/base";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { ActionItem } from "../../../../design-system/packages/nsh-ui/src/actions";
import { TabGroup } from "../ui/TabGroup";
import { basename, formatCount, formatPlural, formatRelativeTime } from "../format";
import { currentLocale, localizeHostError, tr } from "../i18n";
import {
  chooseRepository,
  rescanRepositories,
  revealGitDetail,
  discardGitFile,
  type SelectedGitFile,
  addGitWorktree,
  addWorktreeModalOpen,
  cancelDiscardGitFile,
  cancelRemoveWorktree,
  checkoutGitBranch,
  closeAddWorktreeModal,
  closeCreateBranchModal,
  commitStagedChanges,
  confirmDiscardGitFile,
  confirmingDeleteBranch,
  confirmingDiscardFile,
  confirmingRemoveWorktree,
  createGitBranch,
  deleteGitBranch,
  diffLoading,
  displayRepoFilePath,
  generateAiCommitMessage,
  gitActionBusy,
  gitAiGenerating,
  gitBranches,
  gitBusy,
  gitCommitAmend,
  gitCommitMessage,
  gitCommits,
  gitError,
  gitGraphByHash,
  gitGraphMaxLane,
  gitGraphNote,
  gitGraphRemoteUnsupported,
  gitNotice,
  gitRepoState,
  gitStatus,
  gitTab,
  gitTrustReport,
  gitWorktreeNote,
  gitWorktreeRemoteUnsupported,
  gitWorktrees,
  initializeRepositoryWithAgent,
  newBranchName,
  newBranchOpen,
  newBranchStartPoint,
  newWorktreeBranch,
  newWorktreeCreateBranch,
  openAddWorktreeModal,
  openCreateBranchModal,
  pullCurrentBranch,
  pushCurrentBranch,
  refreshGitWorkbench,
  removeGitWorktree,
  requestDiscardGitFile,
  requestRemoveWorktree,
  selectedGitDiff,
  selectedGitDiffNote,
  selectedGitFile,
  selectGitFile,
  stageGitFiles,
  syncGitWorkspace,
  totalWorkingChanges,
  trustCurrentRepository,
  unstageGitFiles,
  workingFileFilter,
  type GitBranchRow,
  type GitChangedFileRow,
  type GitWorktreeRow,
  type GitCommitRow,
  type GitTab,
  holdGitStatusWatch,
  gitLiveNotice,
  branchFilter,
  checkedGitPaths,
  checkedGitPathSet,
  setCheckedGitPaths,
  stageCheckedGitPaths,
  toggleCheckedGitPath,
  unstageCheckedGitPaths,
  cancelCommitReset,
  cherryPickCommit,
  clearSelectedCommit,
  commitFileDiff,
  commitFileDiffLoading,
  commitFiles,
  commitFilesLoading,
  commitFilesNote,
  confirmCommitReset,
  confirmingCommitReset,
  gitHistoryHasMore,
  gitHistoryLoadingMore,
  historyFilter,
  loadMoreGitHistory,
  requestCommitReset,
  selectCommit,
  selectCommitFile,
  selectedCommit,
  selectedCommitFile,
  branchSwitchBlocker,
  cancelForceDeleteBranch,
  commitAndSwitchBranch,
  confirmingForceDeleteBranch,
  dismissBranchSwitchBlocker,
  localNameForRemoteBranch,
  setCommitAmend,
  switchCommitMessage,
} from "../gitWorkbenchStore";
import { currentRepository, gitCatalog, groupedChanges, repositoryRoot, repositorySnapshots, type GitRepositoryEntry } from "../gitRepositories";
import { fleetDeviceById } from "../fleetStore";
import { toolDeviceId as deviceContext, toolWorkspace as activeWorkspace } from "../auxScope";
import { navigateScene, openInAuxPane } from "../state";
import {
  compactLayout,
  componentWorkbenchAppearance,
  fontMono,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textStyle,
  textTracking,
  touchSlop,
  inputFontSans,
  uiFontWeight,
} from "../theme";
import { deviceException, stateColor } from "../ui/fleet";
import { Icon } from "../ui/icons";
import { ChoiceIndicator } from "../ui/ChoiceIndicator";
import { createDiffViewStyles } from "../ui/markdown";
import {
  MOTION_DURATION,
  paintTransition,
  pressTransition,
  rotatingChevronStyle,
  Spinner,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "../ui/motion";
import {
  FloatingNotice,
  DropdownMenu,
  ModalDialog,
  pushToast,
  SelectDropdown,
  type SelectDropdownOption,
} from "../ui/overlays";
import {
  FieldInput,
  Button,
  EmptyStateCard,
  focusRingStyle,
  IconButton,
  InlineBanner,
  InlineConfirmBar,
  InlineDeleteConfirm,
  InputBox,
  SectionCard,
  SplitHandle,
  ToggleSwitch,
  TooltipBubble,
  type SegmentedTabOption,
} from "../ui/primitives";
import { RemoteWorkspaceStatusBanner } from "../ui/RemoteWorkspaceStatusBanner";
import { Toolbar, ToolbarSeparator } from "../ui/Toolbar";
import { ReviewPlatformView } from "./ReviewPlatformView";
import {
  createSceneWidth,
  toolBarStyle,
  StackBackButton,
  WORKBENCH_TOUCH_MIN,
} from "../ui/workbenchLayout";

export interface GitSceneProps {
  compact?: boolean;
}

const GIT_SIDEBAR_MIN = 200;
const GIT_SIDEBAR_MAX = 520;
const HISTORY_SPLIT_DEFAULT_RATIO = 0.55;
const HISTORY_SPLIT_MIN_RATIO = 0.22;
const HISTORY_SPLIT_MAX_RATIO = 0.78;
const HISTORY_LIST_MIN_WIDTH = 220;
const HISTORY_DETAIL_MIN_WIDTH = 260;
/** Layout gutter occupied by the split handle (9px hit target overlapped by 4px on each side leaves a flush 1px seam). */
const HISTORY_SPLIT_HANDLE_WIDTH = 1;
const LANE_STEP = 14;
const LANE_PAD = 11;
/** Lanes past this share the last column, so a very wide graph cannot crowd out the messages. */
const MAX_DRAWN_LANES = 12;
const MAX_DRAWN_LANES_COMPACT = 6;
const HISTORY_ROW_HEIGHT = 38;

const gitSidebarWidth = signal(260);
const gitHistorySplitRatio = signal(HISTORY_SPLIT_DEFAULT_RATIO);
const gitDiffLayout = signal<"unified" | "split">("unified");

function clampHistorySplitRatio(ratio: number, containerWidth: number): number {
  if (!Number.isFinite(ratio)) return HISTORY_SPLIT_DEFAULT_RATIO;
  const usable = containerWidth - HISTORY_SPLIT_HANDLE_WIDTH;
  if (usable > HISTORY_LIST_MIN_WIDTH + HISTORY_DETAIL_MIN_WIDTH) {
    const minRatio = HISTORY_LIST_MIN_WIDTH / usable;
    const maxRatio = (usable - HISTORY_DETAIL_MIN_WIDTH) / usable;
    return Math.max(minRatio, Math.min(maxRatio, ratio));
  }
  return Math.max(HISTORY_SPLIT_MIN_RATIO, Math.min(HISTORY_SPLIT_MAX_RATIO, ratio));
}

const gitTabs = computed<ReadonlyArray<SegmentedTabOption<GitTab>>>((): ReadonlyArray<SegmentedTabOption<GitTab>> => [
  { value: "working", label: tr("git.tabWorkingCopy"), badge: totalWorkingChanges() },
  { value: "branches", label: tr("git.tabBranches"), badge: gitBranches().length },
  { value: "history", label: tr("git.tabHistory"), badge: gitCommits().length },
  { value: "worktrees", label: tr("git.tabWorktrees"), badge: gitWorktrees().length },
  { value: "pull-requests", label: tr("pullRequests.title"), accessibilityLabel: "git-tab-pull-requests" },
]);

const compactGitTabs = computed<ReadonlyArray<SegmentedTabOption<GitTab>>>((): ReadonlyArray<SegmentedTabOption<GitTab>> => [
  { value: "working", label: tr("git.tabChanges"), badge: compactLayout() ? undefined : totalWorkingChanges() },
  { value: "branches", label: tr("git.tabBranches") },
  { value: "history", label: tr("git.tabHistory") },
  { value: "worktrees", label: tr("git.tabWorktrees") },
  { value: "pull-requests", label: tr(compactLayout() ? "pullRequests.shortTitle" : "pullRequests.title"), accessibilityLabel: "git-tab-pull-requests" },
]);

const branchSelectOptions = computed<ReadonlyArray<SelectDropdownOption<string>>>(() => {
  const currentName = gitStatus()?.current_branch ?? "";
  const locals = gitBranches().filter(branch => !branch.remote);
  const options: SelectDropdownOption<string>[] = locals.map(branch => {
    const syncParts: string[] = [];
    if (branch.ahead > 0) syncParts.push(`+${branch.ahead}`);
    if (branch.behind > 0) syncParts.push(`-${branch.behind}`);
    const syncHint = syncParts.join(" ");
    const desc = [branch.upstream, syncHint].filter(Boolean).join(" · ");
    return {
      value: branch.name,
      label: branch.name,
      description: desc || undefined,
      icon: "git-branch",
      accessibilityLabel: `git-branch-option-${branch.name}`,
    };
  });
  if (currentName && !options.some(opt => opt.value === currentName)) {
    options.unshift({
      value: currentName,
      label: currentName,
      icon: "git-branch",
      accessibilityLabel: `git-branch-option-${currentName}`,
    });
  }
  return options;
});

const branchNeedle = computed(() => branchFilter().trim().toLowerCase());
const matchingBranches = computed(() => {
  const needle = branchNeedle();
  const local: GitBranchRow[] = [];
  const remote: GitBranchRow[] = [];
  for (const branch of gitBranches()) {
    if (needle && !branch.name.toLowerCase().includes(needle)) continue;
    (branch.remote ? remote : local).push(branch);
  }
  return { local, remote };
});
const localBranches = () => matchingBranches().local;
const remoteBranches = () => matchingBranches().remote;

function filterPaths(paths: string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return paths;
  return paths.filter(path => displayRepoFilePath(path).toLowerCase().includes(needle));
}

const filteredConflicts = computed(() =>
  filterPaths(gitStatus()?.conflicts ?? [], workingFileFilter()),
);

const filteredStaged = computed(() => {
  const needle = workingFileFilter().trim().toLowerCase();
  const rows = gitStatus()?.staged ?? [];
  if (!needle) return rows;
  return rows.filter(file => displayRepoFilePath(file.path).toLowerCase().includes(needle));
});

const filteredUnstaged = computed(() => {
  const needle = workingFileFilter().trim().toLowerCase();
  const rows = gitStatus()?.unstaged ?? [];
  if (!needle) return rows;
  return rows.filter(file => displayRepoFilePath(file.path).toLowerCase().includes(needle));
});

const filteredUntracked = computed(() =>
  filterPaths(gitStatus()?.untracked ?? [], workingFileFilter()),
);

function splitDisplayPath(path: string): { fileName: string; dirName: string } {
  const clean = path.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (sepIdx <= 0) return { fileName: basename(clean) || clean, dirName: "" };
  return {
    fileName: clean.slice(sepIdx + 1),
    dirName: clean.slice(0, sepIdx),
  };
}

function laneColor(lane: number): string {
  const lanes = palette().gitLanes;
  const idx = ((lane % lanes.length) + lanes.length) % lanes.length;
  return lanes[idx];
}

function fileLetterColor(tone: "danger" | "success" | "warning" | "muted"): string {
  if (tone === "danger") return stateColor("failed");
  if (tone === "muted") return palette().textMuted;
  return palette().textSecondary;
}

const isRemoteWorkspace = computed(
  () => isRemoteWorkspaceRecord(activeWorkspace()),
);

function diffBadgeFor(
  kind: "staged" | "unstaged" | "untracked" | "conflict",
): { label: string; tone: "danger" | "success" | "warning" | "accent" } {
  if (kind === "conflict") return { label: tr("git.conflict"), tone: "danger" };
  if (kind === "staged") return { label: tr("git.staged"), tone: "success" };
  if (kind === "untracked") return { label: tr("git.untracked"), tone: "accent" };
  return { label: tr("git.working"), tone: "warning" };
}

/** One quiet inline status per row (replaces a pile of badges): parts joined by " · ". */
function QuietStatusText(props: {
  parts: ReadonlyArray<string | false | null | undefined>;
  shrink?: boolean;
  maxWidth?: number;
}) {
  return (
    <If when={props.parts.filter(Boolean).join(" · ")}>
      {text => (
        <Text
          style={{
            flexShrink: props.shrink ? 1 : 0,
            minWidth: 0,
            maxWidth: props.maxWidth,
            ...textStyle("caption", { color: palette().textSecondary, tabular: true }),
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {text()}
        </Text>
      )}
    </If>
  );
}

function GitViewTabs(props: { options: ReadonlyArray<SegmentedTabOption<GitTab>> }) {
  return (
    <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} style={{ width: "100%", minWidth: 0 }}>
      <TabGroup<GitTab>
        size="sm"
        items={props.options.map(({ value, label, badge, accessibilityLabel }) =>
          ({ value, label, badge, accessibilityLabel }))}
        value={gitTab()}
        onChange={next => gitTab.set(next)}
      />
    </Scroll>
  );
}

function GroupHeader(props: {
  label: string;
  count: number;
  expanded: boolean;
  tone?: "accent" | "warning" | "danger" | "success" | "neutral";
  /** Stacked (narrow) layout: a full 44 pt touch row. */
  touch?: boolean;
  onToggle: () => void;
}) {
  return (
    <View
      role="button"
      accessibilityState={{ expanded: props.expanded }}
      onPress={() => props.onToggle()}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        minHeight: props.touch ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
        paddingHorizontal: space.sm,
        paddingVertical: space.xs,
        borderRadius: radii.md,
        borderCurve: "continuous",
        cursor: "pointer",
        userSelect: "none",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
      activeStyle={{ opacity: 0.88 }}
      focusVisibleStyle={focusRingStyle()}
    >
      <View style={rotatingChevronStyle(props.expanded)}>
        <Icon name="chevron-right" size={12} color={palette().textMuted} />
      </View>
      <Text
        style={{
          flex: 1,
          minWidth: 0,
          ...textStyle("caption", { color: palette().textSecondary }),
          fontWeight: uiFontWeight("600"),
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {props.label}
      </Text>
      <Text
        style={{
          flexShrink: 0,
          ...textStyle("caption", { color: palette().textMuted, tabular: true }),
        }}
      >
        {formatCount(props.count)}
      </Text>
    </View>
  );
}

interface GitFileRowProps {
  displayPath: string;
  letter: string;
  tone: "danger" | "success" | "warning" | "muted";
  selected: boolean;
  rowLabel: string;
  primaryIcon: "plus" | "arrow-left";
  primaryLabel: string;
  primaryTooltip: string;
  discardIcon?: "undo" | "trash";
  discardLabel: string;
  discardTooltip: string;
  disabled: boolean;
  /** The row's path, for the batch selection checkbox. */
  checkPath?: string;
  /** Stacked (narrow) layout: a 44 pt row whose actions stay visible (no hover on touch). */
  touch?: boolean;
  onSelect: () => void;
  onPrimaryAction: () => void;
  onDiscard: () => void;
}

/** A 16 px high-contrast checkbox for batch selection of working-copy rows. */
function RowCheckbox(props: { path: string; label: string }) {
  const checked = () => checkedGitPathSet().has(props.path);
  return (
    <View
      role="checkbox"
      accessibilityLabel={`git-check-${props.label}`}
      accessibilityState={{ checked: checked() }}
      hitSlop={touchSlop(space.lg)}
      onPress={() => toggleCheckedGitPath(props.path)}
      style={{
        width: space.lg,
        height: space.lg,
        borderRadius: radii.sm,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        cursor: "pointer",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      activeStyle={tactileActiveStyle(0.95)}
      focusVisibleStyle={focusRingStyle()}
    >
      <ChoiceIndicator kind="checkbox" checked={checked()} size="lg" />
    </View>
  );
}

/** The scene scrolls all groups together. NSH recycles rows in that viewport. */
function GitGroupRows<T>(props: {
  items: readonly T[];
  keyOf: (item: T) => string;
  testID: string;
  children: (item: () => T) => JSX.Element;
}) {
  return (
    <List<T>
      viewport="parent"
      testID={props.testID}
      each={props.items}
      keyExtractor={props.keyOf}
      estimatedItemSize={compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight}
      contentStyle={{ gap: space.hair }}
      style={{ width: "100%" }}
    >
      {item => props.children(item)}
    </List>
  );
}

/**
 * Working-copy file row using sibling pressable label and sibling hover-aligned
 * action IconButtons (never nesting interactive controls inside role="button").
 */
function GitFileRow(props: GitFileRowProps) {
  return (
    <DesignSystemProvider appearance={componentWorkbenchAppearance()}>
      <ActionItem
        layout="row"
        touch={props.touch}
        style={{ borderRadius: radii.md,
          minHeight: props.touch ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
          paddingVertical: space.hair }}
        tooltip={<TooltipBubble text={props.displayPath} />}
        label={props.rowLabel}
        selected={props.selected}
        onPress={props.onSelect}
        accessory={
          <If when={props.checkPath}>
            {checkPath => <RowCheckbox path={checkPath()} label={props.displayPath} />}
          </If>
        }
        actions={<>
          <IconButton
            icon={props.primaryIcon}
            size={props.touch ? "md" : "xs"}
            iconSize={props.touch ? undefined : 12}
            accessibilityLabel={props.primaryLabel}
            tooltip={props.primaryTooltip}
            disabled={props.disabled}
            onPress={props.onPrimaryAction}
          />
          <IconButton
            icon={props.discardIcon ?? "undo"}
            size={props.touch ? "md" : "xs"}
            iconSize={props.touch ? undefined : 12}
            tone="danger"
            accessibilityLabel={props.discardLabel}
            tooltip={props.discardTooltip}
            disabled={props.disabled}
            onPress={props.onDiscard}
          />
        </>}
      >
        <View
          style={{
            minWidth: space.lg,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <Text
            style={{
              ...textStyle("mono", {
                color: fileLetterColor(props.tone),
              }),
              fontWeight: "600",
              textAlign: "center",
            }}
          >
            {props.letter}
          </Text>
        </View>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
          <Text
            style={{
              ...textStyle("label", {
                color: palette().text,
              }),
              fontWeight: uiFontWeight(props.selected ? "600" : "500"),
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis-middle",
            }}
          >
            {splitDisplayPath(props.displayPath).fileName}
          </Text>
          <If when={splitDisplayPath(props.displayPath).dirName}>
            {dir => (
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  ...textStyle("caption", { color: palette().textMuted }),
                  numberOfLines: 1,
                  textOverflow: "ellipsis-start",
                }}
              >
                {dir()}
              </Text>
            )}
          </If>
        </View>
      </ActionItem>
    </DesignSystemProvider>
  );
}

/** Opens a changed file's working copy in the Files editor (the aux pane when compact). */
function openWorkingCopyInFiles(path: string, compact: boolean): void {
  const ws = activeWorkspace();
  const root = repositoryRoot();
  const remote = isRemoteWorkspaceRecord(ws);
  const isAbs = path.startsWith("/") || (!remote && /^[A-Za-z]:[\\/]/.test(path));
  const fullPath = isAbs || !root ? path : joinWorkspacePath(root, path, remote);
  if (compact) {
    openInAuxPane("files", fullPath);
    return;
  }
  void openFileAt(fullPath);
  navigateScene("files");
}

function WorkingCopyView(props: { compact?: boolean; stacked?: boolean; aux?: boolean }) {
  const selectedDiffStats = signal<DiffStats | null>(null);
  const hasDiff = computed(() => !diffLoading() && /\S/.test(selectedGitDiff()));
  // Stacked (narrow) layout: the change list first; a pressed row pushes its diff.
  const detailOpen = signal(false);
  effect(() => {
    const _wsId = activeWorkspace()?.id ?? "";
    void _wsId;
    detailOpen.set(false);
  });
  effect(() => {
    if (!selectedGitFile()) {
      detailOpen.set(false);
    }
  });
  effect(() => {
    if (revealGitDetail() && selectedGitFile()) {
      detailOpen.set(true);
      revealGitDetail.set(false);
    }
  });
  // Collapse the split only on a confirmed clean worktree. A live filter,
  // selection or pending operation still needs its original controls.
  const clean = () => Boolean(gitStatus()) && totalWorkingChanges() === 0 &&
    !workingFileFilter() && !selectedGitFile() && !diffLoading() &&
    !confirmingDiscardFile() && checkedGitPaths().length === 0;
  const singlePane = () => props.stacked || clean();
  const showList = () => !props.stacked || !detailOpen();
  const showDetail = () => !clean() && (!props.stacked || detailOpen());
  const select = (target: Parameters<typeof selectGitFile>[0]) => {
    if (props.stacked) detailOpen.set(true);
    void selectGitFile(target);
  };
  const expanded = signal({
    conflicts: true,
    staged: true,
    unstaged: true,
    untracked: true,
  });

  const toggleGroup = (key: "conflicts" | "staged" | "unstaged" | "untracked") => {
    expanded.update(prev => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        flexDirection: props.stacked ? "column" : "row",
      }}
    >
      <If when={showList()}>
      <View
        style={{
          width: singlePane() ? "100%" : props.aux ? Math.min(gitSidebarWidth(), 280) : gitSidebarWidth(),
          flex: singlePane() ? 1 : undefined,
          minHeight: 0,
          flexShrink: singlePane() ? 1 : 0,
          overflow: "hidden",
          flexDirection: "column",
          backgroundColor: palette().canvas,
        }}
      >
        <If when={!clean()}>
          <View style={{ paddingHorizontal: space.sm, paddingVertical: space.xs, gap: space.xs }}>
            <InputBox
              size="sm"
              leadingIcon="search"
              clearable
              clearLabel={tr("common.clearFilter")}
              value={workingFileFilter()}
              placeholder={props.compact || props.aux ? tr("git.filterFiles") : tr("git.filterChanged")}
              accessibilityLabel="git-filter-files"
              surface="filter"
              onChange={value => workingFileFilter.set(value)}
            />
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
              <Text style={{ ...textStyle("caption", { tabular: true }), marginLeft: space.sm, flexGrow: 1 }}>
                {formatPlural(totalWorkingChanges(), "format.changeOne", "format.changeOther")}
              </Text>
              <Button
                label={tr("git.stageAll")}
                size="xs"
                variant="ghost"
                disabled={gitActionBusy() || totalWorkingChanges() === 0}
                accessibilityLabel="git-stage-all"
                onPress={() => void stageGitFiles([], true)}
              />
              <Button
                label={tr("git.unstageAll")}
                size="xs"
                variant="ghost"
                disabled={gitActionBusy() || (gitStatus()?.staged.length ?? 0) === 0}
                accessibilityLabel="git-unstage-all"
                onPress={() => void unstageGitFiles((gitStatus()?.staged ?? []).map(file => file.path))}
              />
            </View>
          </View>
        </If>

        <If when={checkedGitPaths().length > 0}>
          <View
            accessibilityLabel="git-batch-bar"
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: space.xs,
              paddingHorizontal: space.sm,
              paddingVertical: space.xs,
              borderBottomWidth: 1,
              borderColor: palette().borderSubtle,
              backgroundColor: palette().accentSoft,
            }}
          >
            <Text
              style={{
                flex: 1,
                minWidth: 72,
                ...textStyle("caption", { color: palette().text, tabular: true }),
                fontWeight: uiFontWeight("600"),
              }}
            >
              {tr("git.selectedCount", { count: formatCount(checkedGitPaths().length) })}
            </Text>
            <Button
              label={tr("git.selectAllVisible")}
              size="xs"
              variant="ghost"
              accessibilityLabel="git-select-all"
              onPress={() =>
                setCheckedGitPaths([
                  ...filteredConflicts(),
                  ...filteredStaged().map(file => file.path),
                  ...filteredUnstaged().map(file => file.path),
                  ...filteredUntracked(),
                ])
              }
            />
            <Button
              label={tr("git.stageSelected")}
              size="xs"
              variant="secondary"
              disabled={gitActionBusy()}
              accessibilityLabel="git-stage-selected"
              onPress={() => void stageCheckedGitPaths()}
            />
            <Button
              label={tr("git.unstageSelected")}
              size="xs"
              variant="ghost"
              disabled={gitActionBusy()}
              accessibilityLabel="git-unstage-selected"
              onPress={() => void unstageCheckedGitPaths()}
            />
            <IconButton
              icon="close"
              size="xs"
              iconSize={12}
              tooltip={tr("git.clearSelection")}
              accessibilityLabel="git-clear-selection"
              onPress={() => setCheckedGitPaths([])}
            />
          </View>
        </If>

        <If when={confirmingDiscardFile()}>
          {target => (
            <View style={{ padding: 8, borderBottomWidth: 1, borderColor: palette().borderSubtle }}>
              <InlineConfirmBar
                danger
                message={
                  target().kind === "untracked"
                    ? tr("git.deleteUntrackedConfirm", {
                        path: displayRepoFilePath(target().path),
                      })
                    : tr("git.discardEditsConfirm", {
                        path: displayRepoFilePath(target().path),
                      })
                }
                confirmLabel={
                  target().kind === "untracked" ? tr("common.delete") : tr("common.discard")
                }
                cancelLabel={tr("common.cancel")}
                onConfirm={() => void confirmDiscardGitFile()}
                onCancel={() => cancelDiscardGitFile()}
              />
            </View>
          )}
        </If>

        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          smoothWheel
          style={{ flex: 1, minHeight: 0 }}
          contentStyle={{
            flexGrow: clean() ? 1 : undefined,
            justifyContent: clean() ? "center" : undefined,
            padding: space.sm,
            gap: space.sm,
          }}
        >
          <If when={totalWorkingChanges() === 0}>
            <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 16 }}>
              <EmptyStateCard
                accessibilityLabel="git-clean-worktree"
                icon="check-circle"
                title={tr("pane.changes.none")}
                subtitle={tr("pane.changes.clean")}
              />
            </View>
          </If>

          <If when={filteredConflicts().length > 0}>
            <View style={{ gap: 2 }}>
              <GroupHeader
                label={tr("git.mergeConflicts")}
                count={filteredConflicts().length}
                expanded={expanded().conflicts}
                touch={compactLayout()}
                tone="danger"
                onToggle={() => toggleGroup("conflicts")}
              />
              <If when={expanded().conflicts}>
                <GitGroupRows items={filteredConflicts()} keyOf={path => `conflict:${path}`} testID="git-rows-conflicts">
                  {path => (
                    <GitFileRow
                      displayPath={displayRepoFilePath(path())}
                      letter="!"
                      tone="danger"
                      selected={
                        selectedGitFile()?.path === path() &&
                        selectedGitFile()?.kind === "conflict"
                      }
                      rowLabel={`git-conflict-${displayRepoFilePath(path())}`}
                      checkPath={path()}
                      primaryIcon="plus"
                      primaryLabel={`git-stage-${displayRepoFilePath(path())}`}
                      primaryTooltip={tr("git.markResolved")}
                      discardIcon="undo"
                      discardLabel={`git-discard-${displayRepoFilePath(path())}`}
                      discardTooltip={tr("common.discardChanges")}
                      disabled={gitActionBusy()}
                      touch={compactLayout()}
                      onSelect={() =>
                        select({ path: path(), staged: false, kind: "conflict" })
                      }
                      onPrimaryAction={() => void stageGitFiles([path()])}
                      onDiscard={() =>
                        requestDiscardGitFile({ path: path(), kind: "conflict" })
                      }
                    />
                  )}
                </GitGroupRows>
              </If>
            </View>
          </If>

          <If when={filteredStaged().length > 0}>
            <View style={{ gap: 2 }}>
              <GroupHeader
                label={tr("git.stagedChanges")}
                count={filteredStaged().length}
                expanded={expanded().staged}
                touch={compactLayout()}
                tone="success"
                onToggle={() => toggleGroup("staged")}
              />
              <If when={expanded().staged}>
                <GitGroupRows items={filteredStaged()} keyOf={file => `staged:${file.path}`} testID="git-rows-staged">
                  {file => (
                    <GitFileRow
                      displayPath={displayRepoFilePath(file().path)}
                      letter={file().index_status || file().status || "M"}
                      tone="success"
                      selected={
                        selectedGitFile()?.path === file().path && Boolean(selectedGitFile()?.staged)
                      }
                      rowLabel={`git-staged-${displayRepoFilePath(file().path)}`}
                      checkPath={file().path}
                      primaryIcon="arrow-left"
                      primaryLabel={`git-unstage-${displayRepoFilePath(file().path)}`}
                      primaryTooltip={tr("git.unstage")}
                      discardIcon="undo"
                      discardLabel={`git-discard-${displayRepoFilePath(file().path)}`}
                      discardTooltip={tr("common.discardChanges")}
                      disabled={gitActionBusy()}
                      touch={compactLayout()}
                      onSelect={() =>
                        select({ path: file().path, staged: true, kind: "staged" })
                      }
                      onPrimaryAction={() => void unstageGitFiles([file().path])}
                      onDiscard={() =>
                        requestDiscardGitFile({ path: file().path, kind: "staged" })
                      }
                    />
                  )}
                </GitGroupRows>
              </If>
            </View>
          </If>

          <If when={filteredUnstaged().length > 0}>
            <View style={{ gap: 2 }}>
              <GroupHeader
                label={tr("git.unstagedChanges")}
                count={filteredUnstaged().length}
                expanded={expanded().unstaged}
                touch={compactLayout()}
                tone="warning"
                onToggle={() => toggleGroup("unstaged")}
              />
              <If when={expanded().unstaged}>
                <GitGroupRows items={filteredUnstaged()} keyOf={file => `unstaged:${file.path}`} testID="git-rows-unstaged">
                  {file => (
                    <GitFileRow
                      displayPath={displayRepoFilePath(file().path)}
                      letter={file().workdir_status || file().status || "M"}
                      tone="warning"
                      selected={
                        selectedGitFile()?.path === file().path &&
                        !selectedGitFile()?.staged &&
                        selectedGitFile()?.kind === "unstaged"
                      }
                      rowLabel={`git-unstaged-${displayRepoFilePath(file().path)}`}
                      checkPath={file().path}
                      primaryIcon="plus"
                      primaryLabel={`git-stage-${displayRepoFilePath(file().path)}`}
                      primaryTooltip={tr("git.stageFile")}
                      discardIcon="undo"
                      discardLabel={`git-discard-${displayRepoFilePath(file().path)}`}
                      discardTooltip={tr("common.discardChanges")}
                      disabled={gitActionBusy()}
                      touch={compactLayout()}
                      onSelect={() =>
                        select({
                          path: file().path,
                          staged: false,
                          kind: "unstaged",
                        })
                      }
                      onPrimaryAction={() => void stageGitFiles([file().path])}
                      onDiscard={() =>
                        requestDiscardGitFile({ path: file().path, kind: "unstaged" })
                      }
                    />
                  )}
                </GitGroupRows>
              </If>
            </View>
          </If>

          <If when={filteredUntracked().length > 0}>
            <View style={{ gap: 2 }}>
              <GroupHeader
                label={tr("git.untracked")}
                count={filteredUntracked().length}
                expanded={expanded().untracked}
                touch={compactLayout()}
                tone="accent"
                onToggle={() => toggleGroup("untracked")}
              />
              <If when={expanded().untracked}>
                <GitGroupRows items={filteredUntracked()} keyOf={path => `untracked:${path}`} testID="git-rows-untracked">
                  {path => (
                    <GitFileRow
                      displayPath={displayRepoFilePath(path())}
                      letter="U"
                      tone="muted"
                      selected={
                        selectedGitFile()?.path === path() &&
                        selectedGitFile()?.kind === "untracked"
                      }
                      rowLabel={`git-untracked-${displayRepoFilePath(path())}`}
                      checkPath={path()}
                      primaryIcon="plus"
                      primaryLabel={`git-stage-${displayRepoFilePath(path())}`}
                      primaryTooltip={tr("git.stageFile")}
                      discardIcon="trash"
                      discardLabel={`git-discard-${displayRepoFilePath(path())}`}
                      discardTooltip={tr("git.deleteUntracked")}
                      disabled={gitActionBusy()}
                      touch={compactLayout()}
                      onSelect={() =>
                        select({
                          path: path(),
                          staged: false,
                          kind: "untracked",
                        })
                      }
                      onPrimaryAction={() => void stageGitFiles([path()])}
                      onDiscard={() =>
                        requestDiscardGitFile({ path: path(), kind: "untracked" })
                      }
                    />
                  )}
                </GitGroupRows>
              </If>
            </View>
          </If>
        </Scroll>

        {/* Keep the same editor mounted across status updates to preserve drafts and focus. */}
        <View
          style={{
            width: "100%",
            alignSelf: "center",
            maxWidth: clean() ? layout.modalFormWidth : undefined,
            padding: clean() ? space.lg : space.sm,
            gap: space.xs,
            flexShrink: 0,
          }}
        >
          <View
            style={{
              borderRadius: radii.lg,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: palette().borderSubtle,
              backgroundColor: palette().panelRaised,
              overflow: "hidden",
              ...paintTransition(MOTION_DURATION.fast),
            }}
            hoverStyle={{ borderColor: palette().borderStrong }}
            focusWithinStyle={{
              borderColor: palette().fieldFocusBorder,
            }}
          >
            <View
              style={{
                paddingHorizontal: space.sm + 2,
                paddingTop: space.sm,
                paddingBottom: space.xs,
              }}
            >
              <FieldInput
                value={gitCommitMessage()}
                multiline={true}
                placeholder={tr("git.commitPlaceholder")}
                accessibilityLabel="git-commit-message"
                style={{
                  minHeight: compactLayout() ? 56 : props.aux ? 34 : 44,
                  maxHeight: 104,
                  color: palette().text,
                  placeholderColor: palette().textMuted,
                  caretColor: palette().accent,
                  fontFamily: inputFontSans(),
                  fontSize: compactLayout() ? Math.max(16, textSize(14)) : textSize(13),
                  lineHeight: textLineHeight(compactLayout() ? 16 : 13, 1.45),
                }}
                onChange={event => gitCommitMessage.set(event.value)}
              />
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: space.xs,
                paddingHorizontal: space.sm + 2,
                paddingVertical: space.xs,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <ToggleSwitch
                  value={gitCommitAmend()}
                  onChange={next => setCommitAmend(next)}
                  label={tr("git.amend")}
                  accessibilityLabel="git-commit-amend"
                />
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
                <If
                  when={gitAiGenerating()}
                  else={
                    <IconButton
                      icon="sparkles"
                      size="xs"
                      disabled={gitAiGenerating() || isRemoteWorkspace() || totalWorkingChanges() === 0}
                      accessibilityLabel="git-generate-message"
                      tooltip={
                        isRemoteWorkspace()
                          ? tr("git.remoteAiCommitUnsupported")
                          : tr("git.aiCommitMessage")
                      }
                      onPress={() => void generateAiCommitMessage()}
                    />
                  }
                >
                  <View
                    role="button"
                    disabled={true}
                    accessibilityLabel="git-generate-message"
                    accessibilityState={{ disabled: true, busy: true }}
                    tooltip={<TooltipBubble text={tr("git.generatingCommitMessage")} />}
                    style={{
                      width: 24,
                      height: 24,
                      flexShrink: 0,
                      borderRadius: radii.xs,
                      borderCurve: "continuous",
                      borderWidth: 1,
                      borderColor: palette().accentBorder,
                      backgroundColor: palette().accentSoft,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Spinner size={12} color={palette().accent} />
                  </View>
                </If>
                <Button
                  label={tr("git.commit")}
                  variant="primary"
                  size="xs"
                  leadingIcon="git-commit"
                  loading={gitActionBusy()}
                  disabled={
                    gitActionBusy() ||
                    !gitCommitMessage().trim() ||
                    ((gitStatus()?.staged.length ?? 0) === 0 && !gitCommitAmend())
                  }
                  tooltip={
                    (gitStatus()?.staged.length ?? 0) === 0 && !gitCommitAmend()
                      ? tr("git.stageToCommitHint")
                      : undefined
                  }
                  accessibilityLabel="git-commit-submit"
                  onPress={() => void commitStagedChanges()}
                />
              </View>
            </View>
          </View>
          <If
            when={
              !props.aux &&
              !props.compact &&
              Boolean(gitCommitMessage().trim()) &&
              (gitStatus()?.staged.length ?? 0) === 0 &&
              !gitCommitAmend()
            }
          >
            <Text
              style={{
                ...textStyle("caption", { color: palette().textMuted }),
                paddingHorizontal: space.xs,
              }}
            >
              {tr("git.stageToCommitHint")}
            </Text>
          </If>
        </View>
      </View>

      </If>

      <If when={!singlePane()}>
        <SplitHandle
          accessibilityLabel="Resize changed files pane"
          onReset={() => gitSidebarWidth.set(props.aux ? 268 : 260)}
          onDelta={dx =>
            gitSidebarWidth.update(w =>
              Math.max(GIT_SIDEBAR_MIN, Math.min(GIT_SIDEBAR_MAX, w + dx)),
            )
          }
        />
      </If>

      <If when={showDetail()}>
      <View
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          overflow: "hidden",
          flexDirection: "column",
          backgroundColor: palette().canvas,
        }}
      >
        <If when={props.stacked}>
          <View
            style={{
              height: compactLayout() ? WORKBENCH_TOUCH_MIN : 36,
              borderBottomWidth: 1,
              borderColor: palette().borderSubtle,
              flexDirection: "row",
              alignItems: "stretch",
            }}
          >
            <StackBackButton
              label={tr("git.tabChanges")}
              accessibilityLabel="git-stack-back"
              flush={true}
              onPress={() => detailOpen.set(false)}
            />
          </View>
        </If>
        <If when={selectedGitFile()}>
          {sel => (
            <View
              style={{
                minHeight: props.compact ? 36 : 40,
                paddingHorizontal: props.compact ? space.md : space.lg,
                paddingVertical: props.compact ? space.xs : space.sm,
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: space.sm,
                borderBottomWidth: 1,
                borderColor: palette().borderSubtle,
                backgroundColor: palette().canvas,
              }}
            >
              <View
                tooltip={<TooltipBubble text={displayRepoFilePath(sel().path)} />}
                style={{
                  flex: 1,
                  minWidth: 0,
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: space.sm,
                }}
              >
                <View style={{ flex: 1, minWidth: 120, flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Icon name="file-code" size={14} color={palette().textMuted} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      ...textStyle("caption", { color: palette().text }),
                      fontWeight: uiFontWeight("600"),
                      numberOfLines: 1,
                      textOverflow: "ellipsis-middle",
                    }}
                  >
                    {displayRepoFilePath(sel().path)}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
                  <If when={hasDiff() ? selectedDiffStats() : null}>
                    {stats => (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
                        <Text style={textStyle("mono", { color: palette().textMuted, tabular: true })}>
                          {`+${formatCount(stats().added)}`}
                        </Text>
                        <Text style={textStyle("mono", { color: palette().textMuted, tabular: true })}>
                          {`-${formatCount(stats().deleted)}`}
                        </Text>
                      </View>
                    )}
                  </If>
                  <Text
                    style={{
                      flexShrink: 0,
                      ...textStyle("caption", { color: palette().textSecondary }),
                    }}
                  >
                    {diffBadgeFor(sel().kind).label}
                  </Text>
                  <Button
                    label={tr("git.editWorkingCopy")}
                    size="xs"
                    variant="ghost"
                    leadingIcon="edit"
                    accessibilityLabel="git-edit-working-copy"
                    onPress={() => openWorkingCopyInFiles(sel().path, Boolean(props.aux))}
                  />
                  <If when={diffLoading()}>
                    <Spinner size={12} />
                  </If>
                </View>
              </View>
              <If when={!props.compact}>
                <IconButton
                  icon={gitDiffLayout() === "split" ? "list" : "panel-right"}
                  size="sm"
                  active={gitDiffLayout() === "split"}
                  tooltip={gitDiffLayout() === "split" ? tr("files.diffUnified") : tr("files.diffSplit")}
                  accessibilityLabel={gitDiffLayout() === "split" ? "git-diff-unified" : "git-diff-split"}
                  onPress={() => gitDiffLayout.set(gitDiffLayout() === "split" ? "unified" : "split")}
                />
              </If>
            </View>
          )}
        </If>

        <If when={diffLoading()}>
          <View
            style={{
              flex: 1,
              minHeight: 0,
              padding: space.xl,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: space.sm,
            }}
          >
            <Spinner size={14} />
            <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
              {tr("git.loadingPatch")}
            </Text>
          </View>
        </If>

        <If when={hasDiff()}>
          <View style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}>
            <DiffView
              patch={selectedGitDiff()}
              onStatsChange={({ stats }) => selectedDiffStats.set(stats)}
              language="text"
              layout={props.compact ? "unified" : gitDiffLayout()}
              indicators="bars"
              inline="wordAlt"
              lineNumbers={true}
              fontFamily={fontMono()}
              fontSize={textSize(12)}
              lineHeight={textLineHeight(12, 1.55)}
              contentInset={{ top: space.xs, bottom: space.xs }}
              styles={createDiffViewStyles()}
              style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}
            />
          </View>
        </If>

        <If when={!diffLoading() && !hasDiff()}>
          <View
            style={{
              flex: 1,
              minHeight: 0,
              padding: props.compact ? space.lg : space.xxl,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <EmptyStateCard
              icon="git"
              title={selectedGitFile() ? tr("files.noDiffOutput") : tr("git.noFileSelected")}
              subtitle={
                selectedGitDiffNote()
                  ? localizeHostError(selectedGitDiffNote())
                  : tr("git.selectFileDiffHint")
              }
            />
          </View>
        </If>
      </View>
      </If>
    </View>
  );
}

function BranchesView(props: { compact?: boolean }) {
  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        alignItems: "center",
        backgroundColor: palette().canvas,
      }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: layout.pageWidth,
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          padding: props.compact ? space.md : space.xl,
          gap: props.compact ? space.md : space.lg,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <Text
            style={{
              flex: 1,
              minWidth: 110,
              ...textStyle("sectionTitle", { color: palette().text, tabular: true }),
            }}
          >
            {tr("git.branchesCount", { count: formatCount(gitBranches().length) })}
          </Text>
          <Button
            label={tr("git.newBranch")}
            variant="primary"
            size={props.compact ? "xs" : "sm"}
            leadingIcon="plus"
            accessibilityLabel="git-new-branch-toggle"
            onPress={() => openCreateBranchModal()}
          />
        </View>

        <InputBox
          size="sm"
          leadingIcon="search"
          clearable={true}
          clearLabel={tr("common.clearFilter")}
          value={branchFilter()}
          placeholder={tr("git.filterBranches")}
          accessibilityLabel="git-filter-branches"
          onChange={value => branchFilter.set(value)}
        />

        <If when={confirmingForceDeleteBranch()}>
          {branch => (
            <InlineConfirmBar
              danger
              message={tr("git.forceDeleteBranchConfirm", { name: branch() })}
              confirmLabel={tr("git.forceDeleteBranch")}
              cancelLabel={tr("common.cancel")}
              onConfirm={() => void deleteGitBranch(branch(), true)}
              onCancel={cancelForceDeleteBranch}
            />
          )}
        </If>

        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }} contentStyle={{ gap: space.lg, paddingBottom: space.xl }}>
          <View style={{ gap: space.sm }}>
            <Text
              style={{
                ...textStyle("caption", { color: palette().textMuted, tabular: true }),
                    fontWeight: uiFontWeight("600"),
                paddingHorizontal: space.xs,
              }}
            >
              {tr("git.localCount", { count: formatCount(localBranches().length) })}
            </Text>
            <View
              style={{
                borderRadius: radii.lg,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: palette().borderSubtle,
                backgroundColor: palette().panelRaised,
                overflow: "hidden",
              }}
            >
              <If when={localBranches().length === 0}>
                <View style={{ padding: space.lg }}>
                  <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
                    {tr("git.noLocalBranches")}
                  </Text>
                </View>
              </If>
              <List<GitBranchRow> viewport="parent" each={localBranches()} keyExtractor={branch => branch.name}
                estimatedItemSize={space.x6l}>
                {(branch, index) => (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: props.compact ? space.sm : space.md,
                      paddingHorizontal: props.compact ? space.md : space.lg,
                      paddingVertical: props.compact ? space.sm : space.md,
                      borderBottomWidth: index() < localBranches().length - 1 ? 1 : 0,
                      borderColor: palette().borderSubtle,
                      backgroundColor: branch().current
                        ? palette().surfaceSubtle
                        : "transparent",
                      ...paintTransition(MOTION_DURATION.fast),
                    }}
                    hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().surfaceSubtle }}
                  >
                    <Icon
                      name="git-branch"
                      size={14}
                      color={branch().current ? palette().textSecondary : palette().textMuted}
                    />
                    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
                      <View
                        tooltip={<TooltipBubble text={branch().name} />}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          minWidth: 0,
                          flexWrap: "wrap",
                        }}
                      >
                        <Text
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            ...textStyle("body", { color: palette().text }),
                            fontWeight: uiFontWeight("600"),
                            numberOfLines: 1,
                            textOverflow: "ellipsis-middle",
                          }}
                        >
                          {branch().name}
                        </Text>
                        <QuietStatusText
                          parts={[
                            branch().current && tr("common.current"),
                            branch().ahead > 0 && `↑${formatCount(branch().ahead)}`,
                            branch().behind > 0 && `↓${formatCount(branch().behind)}`,
                          ]}
                        />
                      </View>
                      <Text
                        style={{
                          ...textStyle("mono", { color: palette().textMuted, tabular: true }),
                          numberOfLines: 1,
                          textOverflow: "ellipsis-middle",
                        }}
                      >
                        {[
                          branch().upstream || tr("git.localOnly"),
                          branch().lastCommit ? branch().lastCommit?.slice(0, 7) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                    <If when={!branch().current}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
                        <Button
                          label={tr("git.checkout")}
                          size="xs"
                          variant="secondary"
                          disabled={gitActionBusy()}
                          accessibilityLabel={`git-checkout-${branch().name}`}
                          onPress={() => void checkoutGitBranch(branch().name)}
                        />
                        <InlineDeleteConfirm
                          confirming={confirmingDeleteBranch() === branch().name}
                          onConfirmingChange={next =>
                            confirmingDeleteBranch.set(next ? branch().name : null)
                          }
                          icon="trash"
                          size="xs"
                          disabled={gitActionBusy()}
                          tooltip={tr("git.deleteBranch")}
                          accessibilityLabel={`git-delete-branch-${branch().name}`}
                          confirmAccessibilityLabel={`git-delete-branch-confirm-${branch().name}`}
                          onConfirm={() => void deleteGitBranch(branch().name)}
                        />
                      </View>
                    </If>
                  </View>
                )}
              </List>
            </View>
          </View>

          <If when={remoteBranches().length > 0}>
            <View style={{ gap: space.sm }}>
              <Text
                style={{
                  ...textStyle("caption", { color: palette().textMuted, tabular: true }),
                    fontWeight: uiFontWeight("600"),
                  paddingHorizontal: space.xs,
                }}
              >
                {tr("git.remoteCount", { count: formatCount(remoteBranches().length) })}
              </Text>
              <View
                style={{
                  borderRadius: radii.lg,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().panelRaised,
                  overflow: "hidden",
                }}
              >
                <List<GitBranchRow> viewport="parent" each={remoteBranches()} keyExtractor={branch => branch.name}
                  estimatedItemSize={layout.touchTarget}>
                  {(branch, index) => (
                    <View
                      tooltip={<TooltipBubble text={branch().name} />}
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: props.compact ? space.sm : space.md,
                        paddingHorizontal: props.compact ? space.md : space.lg,
                        paddingVertical: props.compact ? space.sm : space.md,
                        borderBottomWidth: index() < remoteBranches().length - 1 ? 1 : 0,
                        borderColor: palette().borderSubtle,
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 140, flexDirection: "row", alignItems: "center", gap: space.sm }}>
                        <Icon name="network" size={14} color={palette().textMuted} />
                        <Text
                          style={{
                            flex: 1,
                            minWidth: 0,
                            ...textStyle("label", { color: palette().textSecondary }),
                            numberOfLines: 1,
                            textOverflow: "ellipsis-middle",
                          }}
                        >
                          {branch().name}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
                        <QuietStatusText parts={[tr("common.remote")]} />
                        <Button
                          label={tr("git.checkoutAsLocal")}
                          size="xs"
                          variant="ghost"
                          disabled={gitActionBusy()}
                          tooltip={tr("git.checkoutAsLocalHint", { name: localNameForRemoteBranch(branch().name) })}
                          accessibilityLabel={`git-checkout-remote-${branch().name}`}
                          onPress={() => void checkoutGitBranch(branch().name)}
                        />
                      </View>
                    </View>
                  )}
                </List>
              </View>
            </View>
          </If>
        </Scroll>
      </View>
    </View>
  );
}

function CommitGraphRail(props: {
  commit: GitCommitRow;
  index: number;
  total: number;
  railWidth: number;
  maxLanes: number;
  selected?: boolean;
}) {
  return (
    <Canvas
      style={{
        width: props.railWidth,
        alignSelf: "stretch",
        minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : HISTORY_ROW_HEIGHT,
        flexShrink: 0,
        pointerEvents: "none",
      }}
      draw={(cx, size) => {
        if (size.width <= 0 || size.height <= 0) return;
        const p = palette();
        const node = gitGraphByHash()[props.commit.hash];
        const lane = node?.lane ?? 0;
        const passing = node?.passingLanes ?? [];
        const merging = node?.mergingLanes ?? [];
        const forking = node?.forkingLanes ?? [];
        const isHead = Boolean(node?.refs?.some(r => r.isHead || r.isCurrent));
        const isFirst = props.index === 0;
        const isLast = props.index >= props.total - 1;
        const hasParents = props.commit.parents.length > 0;

        const xOf = (l: number) => LANE_PAD + Math.min(Math.max(0, l), Math.max(1, props.maxLanes) - 1) * LANE_STEP;
        const nodeX = xOf(lane);
        const cy = size.height / 2;

        cx.save();
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.lineWidth = 2;

        // 1. Passing lanes continuing uninterrupted top-to-bottom.
        for (const pLane of passing) {
          const px = xOf(pLane);
          cx.strokeStyle = laneColor(pLane);
          cx.beginPath();
          cx.moveTo(px, 0);
          cx.lineTo(px, size.height);
          cx.stroke();
        }

        // 2. Primary commit vertical spine segments.
        cx.strokeStyle = laneColor(lane);
        if (!isFirst) {
          cx.beginPath();
          cx.moveTo(nodeX, 0);
          cx.lineTo(nodeX, cy);
          cx.stroke();
        }
        if (!isLast && (hasParents || !node)) {
          cx.beginPath();
          cx.moveTo(nodeX, cy);
          cx.lineTo(nodeX, size.height);
          cx.stroke();
        }

        // 3. Merging branches curving upward from below into this commit node.
        for (const mLane of merging) {
          const mx = xOf(mLane);
          cx.strokeStyle = laneColor(mLane);
          cx.beginPath();
          cx.moveTo(mx, size.height);
          cx.bezierCurveTo(
            mx,
            cy + size.height * 0.28,
            nodeX,
            cy + size.height * 0.22,
            nodeX,
            cy,
          );
          cx.stroke();
        }

        // 4. Forking branches curving upward from this commit node into upper lanes.
        for (const fLane of forking) {
          const fx = xOf(fLane);
          cx.strokeStyle = laneColor(fLane);
          cx.beginPath();
          cx.moveTo(nodeX, cy);
          cx.bezierCurveTo(
            nodeX,
            cy - size.height * 0.22,
            fx,
            cy - size.height * 0.28,
            fx,
            0,
          );
          cx.stroke();
        }

        // 5. Commit node dot with crisp knockout halo matching the row surface.
        const dotColor = laneColor(lane);
        cx.fillStyle = props.selected ? p.accentSoft : p.canvas;
        cx.beginPath();
        cx.arc(nodeX, cy, isHead ? 6.5 : 5.5, 0, Math.PI * 2);
        cx.fill();

        if (isHead) {
          cx.strokeStyle = dotColor;
          cx.lineWidth = 1.5;
          cx.beginPath();
          cx.arc(nodeX, cy, 6.2, 0, Math.PI * 2);
          cx.stroke();
        }

        cx.fillStyle = dotColor;
        cx.beginPath();
        cx.arc(nodeX, cy, isHead ? 3.8 : 3.6, 0, Math.PI * 2);
        cx.fill();

        cx.restore();
      }}
    />
  );
}

function commitTimeMs(date: string): number | undefined {
  if (!date) return undefined;
  const parsed = Date.parse(date.includes("T") ? date : date.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function commitRelativeDate(date: string): string {
  const ms = commitTimeMs(date);
  return ms === undefined ? date : formatRelativeTime(ms);
}

const filteredCommits = computed<GitCommitRow[]>(() => {
  const needle = historyFilter().trim().toLowerCase();
  if (!needle) return gitCommits();
  return gitCommits().filter(
    commit =>
      commit.message.toLowerCase().includes(needle) ||
      commit.author.toLowerCase().includes(needle) ||
      commit.authorEmail.toLowerCase().includes(needle) ||
      commit.hash.startsWith(needle),
  );
});

function changedFileLetter(status: string): { letter: string; tone: "danger" | "success" | "warning" | "muted" } {
  const value = status.toLowerCase();
  if (value.startsWith("add")) return { letter: "A", tone: "success" };
  if (value.startsWith("del")) return { letter: "D", tone: "danger" };
  if (value.startsWith("ren")) return { letter: "R", tone: "warning" };
  if (value.startsWith("cop")) return { letter: "C", tone: "warning" };
  return { letter: "M", tone: "warning" };
}

function HistoryRow(props: {
  commit: GitCommitRow;
  index: number;
  total: number;
  railWidth: number;
  maxLanes: number;
  compact?: boolean;
  /** Laid-out width of the commit list pane (0 before first layout). */
  paneWidth?: number;
}) {
  const selected = () => selectedCommit()?.hash === props.commit.hash;
  const subject = () => props.commit.message.split("\n")[0] || tr("git.noCommitMessage");
  const availableWidth = () => {
    const w = props.paneWidth ?? 0;
    return w > 0 ? Math.max(0, w - props.railWidth) : 0;
  };
  const hideAuthor = () => Boolean(props.compact) || (availableWidth() > 0 && availableWidth() < 400);
  const hideDate = () => !props.compact && availableWidth() > 0 && availableWidth() < 300;
  const hideRefs = () => availableWidth() > 0 && availableWidth() < 260;
  const narrowRow = () => Boolean(props.compact) || (availableWidth() > 0 && availableWidth() < 360);
  return (
    <View
      role="button"
      accessibilityLabel={`git-commit-row-${props.commit.shortHash}`}
      accessibilityState={{ selected: selected() }}
      tooltip={<TooltipBubble text={`${subject()}\n${props.commit.author} · ${props.commit.date}`} />}
      onPress={() => void selectCommit(props.commit)}
      style={{
        flexDirection: "row",
        alignItems: "stretch",
        overflow: "hidden",
        minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : HISTORY_ROW_HEIGHT,
        paddingRight: narrowRow() ? space.md : space.lg,
        backgroundColor: selected() ? palette().accentSoft : "transparent",
        cursor: "pointer",
        userSelect: "none",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: selected() ? palette().accentSoft : palette().panelHover }}
      focusVisibleStyle={focusRingStyle()}
    >
      <CommitGraphRail
        commit={props.commit}
        index={props.index}
        total={props.total}
        railWidth={props.railWidth}
        maxLanes={props.maxLanes}
        selected={selected()}
      />
      <View
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingLeft: space.xs,
        }}
      >
        <Text
          style={{
            flexShrink: 1,
            minWidth: hideDate() ? 0 : narrowRow() ? 84 : 120,
            ...textStyle("label", {
              color: palette().text,
            }),
            fontWeight: uiFontWeight(selected() ? "600" : "500"),
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {subject()}
        </Text>
        <If when={!hideRefs()}>
          <QuietStatusText
            shrink
            maxWidth={hideDate() ? 64 : narrowRow() ? 84 : 168}
            parts={(gitGraphByHash()[props.commit.hash]?.refs ?? []).map(refItem => refItem.name)}
          />
        </If>
        <View style={{ flex: 1, minWidth: 0 }} />
        <If when={!hideAuthor()}>
          <Text
            style={{
              maxWidth: 140,
              ...textStyle("caption", { color: palette().textMuted }),
              numberOfLines: 1,
              textOverflow: "ellipsis",
              flexShrink: 0,
            }}
          >
            {props.commit.author}
          </Text>
        </If>
        <If when={!hideDate()}>
          <Text
            style={{
              minWidth: narrowRow() ? 0 : 72,
              ...textStyle("caption", { color: palette().textMuted, tabular: true }),
              textAlign: "right",
              numberOfLines: 1,
              flexShrink: 0,
            }}
          >
            {commitRelativeDate(props.commit.date)}
          </Text>
        </If>
        <Text
          style={{
            width: 58,
            ...textStyle("mono", { color: palette().textSecondary, tabular: true }),
            textAlign: "right",
            flexShrink: 0,
          }}
        >
          {props.commit.shortHash}
        </Text>
      </View>
    </View>
  );
}

/** The selected commit: message, identity, actions, its files and the diff of one. */
function CommitDetailsPane(props: { compact?: boolean; stacked?: boolean; flexGrow?: number }) {
  const resetMenuOpen = signal(false);
  const resetMenuAnchor = signal<ViewRef | null>(null);
  return (
    <If when={selectedCommit()}>
      {commit => (
        <View
          testID="git-history-details-pane"
          accessibilityLabel="git-commit-details"
          style={{
            flexGrow: props.flexGrow ?? 1,
            flexShrink: 1,
            flexBasis: 0,
            minWidth: 0,
            minHeight: 0,
            overflow: "hidden",
            flexDirection: "column",
            borderLeftWidth: 0,
            borderTopWidth: props.compact && !props.stacked ? 1 : 0,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvas,
          }}
        >
          <If when={props.stacked}>
            <View
              style={{
                height: compactLayout() ? WORKBENCH_TOUCH_MIN : 36,
                borderBottomWidth: 1,
                borderColor: palette().borderSubtle,
                flexDirection: "row",
                alignItems: "stretch",
              }}
            >
              <StackBackButton
                label={tr("git.tabHistory")}
                accessibilityLabel="git-stack-back"
                flush={true}
                onPress={clearSelectedCommit}
              />
            </View>
          </If>
          <View
            style={{
              padding: props.compact ? space.md : space.lg,
              gap: space.sm,
              borderBottomWidth: 1,
              borderColor: palette().borderSubtle,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  ...textStyle("body", { color: palette().text }),
                            fontWeight: uiFontWeight("600"),
                  userSelect: "text",
                }}
              >
                {commit().message.split("\n")[0] || tr("git.noCommitMessage")}
              </Text>
              <If when={!props.stacked}>
                <IconButton
                  icon="close"
                  size="xs"
                  iconSize={12}
                  tooltip={tr("common.close")}
                  accessibilityLabel="git-commit-details-close"
                  onPress={clearSelectedCommit}
                />
              </If>
            </View>
            <If when={commit().message.split("\n").slice(1).join("\n").trim()}>
              {body => (
                <Text
                  style={{
                    ...textStyle("caption", { color: palette().textSecondary }),
                    userSelect: "text",
                  }}
                >
                  {body()}
                </Text>
              )}
            </If>
            <Text
              style={{
                ...textStyle("caption", { color: palette().textMuted }),
                numberOfLines: 2,
              }}
            >
              {`${commit().author}${commit().authorEmail ? ` <${commit().authorEmail}>` : ""} · ${commit().date}`}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
              <Text
                style={{
                  ...textStyle("mono", { color: palette().textSecondary, tabular: true }),
                  userSelect: "text",
                }}
              >
                {commit().hash.slice(0, 12)}
              </Text>
              <Button
                label={tr("git.copyHash")}
                size="xs"
                variant="ghost"
                leadingIcon="copy"
                accessibilityLabel="git-commit-copy-hash"
                onPress={() =>
                  void Clipboard.writeText(commit().hash).then(
                    () => pushToast(tr("git.hashCopied"), "success"),
                    error => pushToast(localizeHostError(error), "error"),
                  )
                }
              />
              <View style={{ flex: 1 }} />
              <Button
                label={tr("git.cherryPick")}
                size="xs"
                variant="secondary"
                disabled={gitActionBusy()}
                accessibilityLabel="git-commit-cherry-pick"
                onPress={() => void cherryPickCommit(commit())}
              />
              <View ref={el => resetMenuAnchor.set(el)}>
                <Button
                  label={tr("git.resetTo")}
                  size="xs"
                  variant="secondary"
                  trailingIcon="chevron-down"
                  disabled={gitActionBusy()}
                  accessibilityLabel="git-commit-reset"
                  onPress={() => resetMenuOpen.set(!resetMenuOpen())}
                />
              </View>
            </View>
            <DropdownMenu
              open={resetMenuOpen()}
              anchor={resetMenuAnchor()}
              align="end"
              items={(["soft", "mixed", "hard"] as const).map(mode => ({
                id: `reset-${mode}`,
                label: tr(mode === "soft" ? "git.resetSoft" : mode === "mixed" ? "git.resetMixed" : "git.resetHard"),
                danger: mode === "hard",
                accessibilityLabel: `git-commit-reset-${mode}`,
                onSelect: () => requestCommitReset(commit().hash, mode),
              }))}
              onClose={() => resetMenuOpen.set(false)}
            />
            <If when={confirmingCommitReset()}>
              {pending => (
                <InlineConfirmBar
                  danger={pending().mode === "hard"}
                  message={tr(pending().mode === "hard" ? "git.resetHardConfirm" : "git.resetConfirm", {
                    mode: pending().mode,
                    hash: pending().hash.slice(0, 7),
                  })}
                  confirmLabel={tr("git.resetConfirmAction")}
                  cancelLabel={tr("common.cancel")}
                  onConfirm={() => void confirmCommitReset()}
                  onCancel={cancelCommitReset}
                />
              )}
            </If>
          </View>
          <View style={{ flex: 1, minHeight: 0, flexDirection: "column" }}>
            <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: props.compact ? 140 : 200, minHeight: 0, flexShrink: 0 }}>
              <View style={{ padding: space.xs, gap: 2 }}>
                <If when={commitFilesLoading()}>
                  <View style={{ flexDirection: "row", gap: space.xs, alignItems: "center", padding: space.xs }}>
                    <Spinner size={12} />
                    <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
                      {tr("common.loading")}
                    </Text>
                  </View>
                </If>
                <If when={commitFilesNote()}>
                  {note => <FloatingNotice tone="warning" message={localizeHostError(note())} />}
                </If>
                <List<GitChangedFileRow> viewport="parent" each={commitFiles()} keyExtractor={file => file.path}
                  estimatedItemSize={compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight}
                  contentStyle={{ gap: space.hair }}>
                  {file => (
                    <View
                      role="button"
                      accessibilityLabel={`git-commit-file-${displayRepoFilePath(file().path)}`}
                      accessibilityState={{ selected: selectedCommitFile() === file().path }}
                      onPress={() => void selectCommitFile(file().path)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.sm,
                        minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
                        paddingHorizontal: space.sm,
                        borderRadius: radii.md,
                        borderCurve: "continuous",
                        backgroundColor: selectedCommitFile() === file().path ? palette().accentSoft : "transparent",
                        cursor: "pointer",
                        userSelect: "none",
                        ...paintTransition(MOTION_DURATION.fast),
                      }}
                      hoverStyle={{
                        backgroundColor: selectedCommitFile() === file().path ? palette().accentSoft : palette().panelHover,
                      }}
                      focusVisibleStyle={focusRingStyle()}
                    >
                      <Text
                        style={{
                          width: space.lg,
                          ...textStyle("mono", {
                            color: fileLetterColor(changedFileLetter(file().status).tone),
                          }),
                          fontWeight: "600",
                          textAlign: "center",
                        }}
                      >
                        {changedFileLetter(file().status).letter}
                      </Text>
                      <Text
                        style={{
                          flex: 1,
                          minWidth: 0,
                          ...textStyle("caption", { color: palette().text }),
                          numberOfLines: 1,
                          textOverflow: "ellipsis-start",
                        }}
                      >
                        {displayRepoFilePath(file().path)}
                      </Text>
                    </View>
                  )}
                </List>
              </View>
            </Scroll>
            <View style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden", borderTopWidth: 1, borderColor: palette().borderSubtle }}>
              <If
                when={!commitFileDiffLoading() && commitFileDiff().trim()}
                else={
                  <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.lg }}>
                    <If when={commitFileDiffLoading()} else={
                      <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
                        {selectedCommitFile() ? tr("files.noDiffOutput") : tr("git.selectCommitFile")}
                      </Text>
                    }>
                      <Spinner size={14} />
                    </If>
                  </View>
                }
              >
                <DiffView
                  patch={commitFileDiff()}
                  language="text"
                  layout="unified"
                  indicators="bars"
                  inline="wordAlt"
                  lineNumbers={true}
                  fontFamily={fontMono()}
                  fontSize={textSize(12)}
                  lineHeight={textLineHeight(12, 1.55)}
                  contentInset={{ top: space.xs, bottom: space.xs }}
                  styles={createDiffViewStyles()}
                  style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}
                />
              </If>
            </View>
          </View>
        </View>
      )}
    </If>
  );
}

function HistoryView(props: { compact?: boolean; stacked?: boolean }) {
  const containerWidth = signal(0);
  let dragRatio: number | null = null;
  const sideBySide = () => !props.compact && !props.stacked && Boolean(selectedCommit());
  const effectiveRatio = computed(() =>
    clampHistorySplitRatio(gitHistorySplitRatio(), containerWidth()),
  );
  const listPaneWidth = computed(() => {
    const total = containerWidth();
    if (total <= 0) return 0;
    if (!sideBySide()) return total;
    return Math.round((total - HISTORY_SPLIT_HANDLE_WIDTH) * effectiveRatio());
  });
  const maxLanes = () =>
    props.compact || compactLayout() || (listPaneWidth() > 0 && listPaneWidth() < 400)
      ? MAX_DRAWN_LANES_COMPACT
      : MAX_DRAWN_LANES;
  const graphRailWidth = computed(() => {
    const laneCount = Math.max(1, Math.min(maxLanes(), (gitGraphMaxLane() || 0) + 1));
    return LANE_PAD * 2 + Math.max(0, laneCount - 1) * LANE_STEP;
  });

  return (
    <View
      onLayout={event => {
        const next = Math.round(event.bounds.size.width);
        if (next > 0 && next !== untracked(() => containerWidth())) {
          containerWidth.set(next);
        }
      }}
      style={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        overflow: "hidden",
        flexDirection: props.compact ? "column" : "row",
        backgroundColor: palette().canvas,
      }}
    >
      {/* Stacked: a selected commit is pushed over the list (back clears the selection). */}
      <If when={!props.stacked || !selectedCommit()}>
      <View
        testID="git-history-list-pane"
        style={{
          flexGrow: sideBySide() ? effectiveRatio() : 1,
          flexShrink: 1,
          flexBasis: 0,
          minHeight: 0,
          minWidth: 0,
          overflow: "hidden",
          flexDirection: "column",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: props.compact ? space.md : space.lg,
            paddingVertical: space.sm,
            borderBottomWidth: 1,
            borderColor: palette().borderSubtle,
          }}
        >
          <Icon name="history" size={14} color={palette().textSecondary} />
          <Text
            style={{
              ...textStyle("label", { color: palette().text }),
              fontWeight: uiFontWeight("600"),
              flexShrink: 0,
            }}
          >
            {tr("git.commitHistory")}
          </Text>
          <Text
            style={{
              ...textStyle("caption", { color: palette().textMuted, tabular: true }),
              flexShrink: 0,
            }}
          >
            {formatPlural(gitCommits().length, "format.commitOne", "format.commitOther")}
          </Text>
          <View style={{ flex: 1, minWidth: 140, maxWidth: 280, marginLeft: "auto" }}>
            <InputBox
              size="sm"
              leadingIcon="search"
              clearable={true}
              clearLabel={tr("common.clearFilter")}
              value={historyFilter()}
              placeholder={tr("git.filterHistory")}
              accessibilityLabel="git-filter-history"
              onChange={value => historyFilter.set(value)}
            />
          </View>
        </View>

        <If when={gitGraphRemoteUnsupported() || gitGraphNote()}>
          <View style={{ paddingHorizontal: props.compact ? space.md : space.lg, paddingTop: space.sm }}>
            <InlineBanner
              tone={gitGraphRemoteUnsupported() ? "info" : "warning"}
              message={
                gitGraphRemoteUnsupported()
                  ? tr("git.remoteGraphUnsupported")
                  : localizeHostError(gitGraphNote())
              }
              accessibilityLabel={
                gitGraphRemoteUnsupported() && currentLocale() === "en-US"
                  ? "Commit lane graphs are available on local workspaces only. Showing linear commit history for this remote workspace."
                  : undefined
              }
            />
          </View>
        </If>

        <If
          when={filteredCommits().length > 0}
          else={
            <View style={{ flex: 1, minHeight: 0, paddingVertical: space.xs, paddingBottom: space.lg }}>
              <If when={gitCommits().length === 0}>
                <View style={{ padding: space.xl }}>
                  <EmptyStateCard icon="history" title={tr("git.noCommitsTitle")} subtitle={tr("git.noCommitsSubtitle")} />
                </View>
              </If>
              <If when={gitCommits().length > 0}>
                <Text
                  style={{
                    padding: space.lg,
                    ...textStyle("caption", { color: palette().textMuted }),
                    textAlign: "center",
                  }}
                >
                  {tr("git.noHistoryMatches")}
                </Text>
              </If>
            </View>
          }
        >
          <List<GitCommitRow>
            wheelLineHeight={desktopWheelLineHeight()}
            smoothWheel
            style={{ flex: 1, minHeight: 0 }}
            contentStyle={{ paddingVertical: space.xs, paddingBottom: space.lg }}
            each={filteredCommits()}
            keyExtractor={commit => commit.hash || commit.shortHash}
            estimatedItemSize={compactLayout() ? WORKBENCH_TOUCH_MIN : HISTORY_ROW_HEIGHT}
            footer={
              <If when={gitHistoryHasMore() && !historyFilter().trim()}>
                <View style={{ alignItems: "center", paddingTop: space.sm }}>
                  <Button
                    label={gitHistoryLoadingMore() ? tr("common.loading") : tr("git.loadMoreCommits")}
                    size="xs"
                    variant="ghost"
                    loading={gitHistoryLoadingMore()}
                    accessibilityLabel="git-history-load-more"
                    onPress={() => void loadMoreGitHistory()}
                  />
                </View>
              </If>
            }
          >
            {(commit, index) => (
              <HistoryRow
                commit={commit()}
                index={historyFilter().trim() ? 0 : index()}
                total={historyFilter().trim() ? 1 : filteredCommits().length}
                railWidth={graphRailWidth()}
                maxLanes={maxLanes()}
                compact={props.compact}
                paneWidth={listPaneWidth()}
              />
            )}
          </List>
        </If>
      </View>
      </If>
      <If when={sideBySide()}>
        <SplitHandle
          accessibilityLabel="git-history-split-handle"
          style={{ marginHorizontal: -4, zIndex: 2 }}
          onDragStateChange={dragging => {
            dragRatio = dragging ? effectiveRatio() : null;
          }}
          onReset={() => gitHistorySplitRatio.set(HISTORY_SPLIT_DEFAULT_RATIO)}
          onDelta={dx => {
            const total = containerWidth();
            const usable = Math.max(
              HISTORY_LIST_MIN_WIDTH + HISTORY_DETAIL_MIN_WIDTH,
              total - HISTORY_SPLIT_HANDLE_WIDTH,
            );
            const next = clampHistorySplitRatio((dragRatio ?? effectiveRatio()) + dx / usable, total);
            dragRatio = next;
            gitHistorySplitRatio.set(next);
          }}
        />
      </If>
      <CommitDetailsPane
        compact={props.compact}
        stacked={props.stacked}
        flexGrow={sideBySide() ? 1 - effectiveRatio() : 1}
      />
    </View>
  );
}

function WorktreesView(props: { compact?: boolean }) {
  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        alignItems: "center",
        backgroundColor: palette().canvas,
      }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: layout.pageWidth,
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          padding: props.compact ? space.md : space.xl,
          gap: props.compact ? space.md : space.lg,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <View style={{ flex: 1, minWidth: 140, gap: space.xs }}>
            <Text style={{ ...textStyle("sectionTitle", { color: palette().text, tabular: true }) }}>
              {tr("git.worktreesCount", { count: formatCount(gitWorktrees().length) })}
            </Text>
            <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
              {tr("git.worktreesSubtitle")}
            </Text>
          </View>
          <Button
            label={tr("git.addWorktree")}
            variant="primary"
            size={props.compact ? "xs" : "sm"}
            leadingIcon="folder-plus"
            disabled={isRemoteWorkspace() || gitActionBusy()}
            accessibilityLabel="git-add-worktree-open"
            onPress={() => openAddWorktreeModal()}
          />
        </View>

        <If when={gitWorktreeRemoteUnsupported() || gitWorktreeNote()}>
          <InlineBanner
            tone={gitWorktreeRemoteUnsupported() ? "info" : "warning"}
            message={
              gitWorktreeRemoteUnsupported()
                ? tr("git.remoteWorktreeUnsupported")
                : localizeHostError(gitWorktreeNote())
            }
            accessibilityLabel={
              gitWorktreeRemoteUnsupported() && currentLocale() === "en-US"
                ? "Git worktrees are supported on local workspaces only. Remote SSH worktrees are not available yet."
                : undefined
            }
          />
        </If>

        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }} contentStyle={{ paddingBottom: space.lg }}>
          <If when={gitWorktrees().length === 0 && !gitWorktreeRemoteUnsupported() && !gitWorktreeNote()}>
            <EmptyStateCard
              icon="folder-plus"
              title={tr("git.noWorktreesTitle")}
              subtitle={tr("git.noWorktreesSubtitle")}
            />
          </If>

          <If when={gitWorktrees().length > 0}>
            <View
              style={{
                borderRadius: radii.lg,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: palette().borderSubtle,
                backgroundColor: palette().panelRaised,
                overflow: "hidden",
              }}
            >
              <List<GitWorktreeRow> viewport="parent" each={gitWorktrees()} keyExtractor={wt => wt.path}
                estimatedItemSize={space.x6l}>
                {(wt, index) => (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: props.compact ? space.sm : space.md,
                      paddingHorizontal: props.compact ? space.md : space.lg,
                      paddingVertical: props.compact ? space.sm : space.md,
                      borderBottomWidth: index() < gitWorktrees().length - 1 ? 1 : 0,
                      borderColor: palette().borderSubtle,
                      backgroundColor: wt().isMain
                        ? palette().surfaceSubtle
                        : "transparent",
                    }}
                  >
                    <Icon
                      name="git-branch"
                      size={16}
                      color={wt().isMain ? palette().textSecondary : palette().textMuted}
                    />
                    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          minWidth: 0,
                          flexWrap: "wrap",
                        }}
                      >
                        <Text
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            ...textStyle("body", { color: palette().text }),
                            fontWeight: uiFontWeight("600"),
                            numberOfLines: 1,
                            textOverflow: "ellipsis-middle",
                          }}
                        >
                          {wt().branch || tr("git.detachedHead")}
                        </Text>
                        <QuietStatusText
                          parts={[
                            wt().isMain && tr("git.worktreeMain"),
                            wt().isLocked && tr("git.worktreeLocked"),
                            wt().isPrunable && tr("git.worktreePrunable"),
                            wt().head ? wt().head.slice(0, 7) : null,
                          ]}
                        />
                      </View>
                      <View tooltip={<TooltipBubble text={wt().path} />} style={{ minWidth: 0 }}>
                        <Text
                          style={{
                            ...textStyle("mono", { color: palette().textMuted }),
                            numberOfLines: 1,
                            textOverflow: "ellipsis-middle",
                          }}
                        >
                          {wt().path}
                        </Text>
                      </View>
                    </View>

                    <If when={!wt().isMain}>
                      <InlineDeleteConfirm
                        confirming={confirmingRemoveWorktree() === wt().path}
                        onConfirmingChange={next => {
                          if (next) requestRemoveWorktree(wt().path);
                          else cancelRemoveWorktree();
                        }}
                        icon="trash"
                        size="xs"
                        disabled={gitActionBusy() || isRemoteWorkspace()}
                        accessibilityLabel={`git-remove-worktree-${wt().path}`}
                        confirmAccessibilityLabel={`git-remove-worktree-confirm-${wt().path}`}
                        tooltip={tr("git.removeWorktree")}
                        onConfirm={() => void removeGitWorktree(wt().path)}
                      />
                    </If>
                  </View>
                )}
              </List>
            </View>
          </If>
        </Scroll>
      </View>
    </View>
  );
}

function GitBranchControls(props: { compact?: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1 }}>
      <If when={gitRepoState() === "trusted"}>
        <SelectDropdown
          options={branchSelectOptions()}
          value={gitStatus()?.current_branch ?? ""}
          placeholder={tr("git.branchMenu")}
          variant="ghost"
          size="sm"
          searchable={!props.compact}
          searchPlaceholder={tr("git.filterBranches")}
          disabled={gitActionBusy() || branchSelectOptions().length === 0}
          minWidth={props.compact ? 96 : 152}
          maxWidth={props.compact ? 168 : 240}
          accessibilityLabel="git-branch-switcher"
          onChange={branch => {
            if (branch && branch !== gitStatus()?.current_branch) {
              void checkoutGitBranch(branch);
            }
          }}
        />
      </If>
      <If when={gitRepoState() !== "trusted"}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          <Icon name="git-branch" size={14} color={palette().textMuted} />
          <Text
            style={{
              color: palette().text,
              fontSize: textSize(13),
              lineHeight: textLineHeight(13, 1.3),
              letterSpacing: textTracking(13),
              fontWeight: uiFontWeight("600"),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {tr("git.title")}
          </Text>
        </View>
      </If>

      <QuietStatusText
        parts={[
          (gitStatus()?.ahead ?? 0) > 0 && `↑${formatCount(gitStatus()?.ahead ?? 0)}`,
          (gitStatus()?.behind ?? 0) > 0 && `↓${formatCount(gitStatus()?.behind ?? 0)}`,
        ]}
      />

      <If when={gitRepoState() === "trusted"}>
        <IconButton
          icon="plus"
          size="sm"
          accessibilityLabel="git-new-branch-toolbar"
          tooltip={tr("git.newBranch")}
          disabled={gitActionBusy()}
          onPress={() => openCreateBranchModal()}
        />
      </If>
    </View>
  );
}

function hasRepositoryPicker(): boolean {
  const catalog = gitCatalog();
  return !!catalog && (currentRepository()?.id !== "." || catalog.repositories.length > 1 || catalog.incomplete);
}

function GitSyncActions(props: { compact?: boolean; onAdd: () => void }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: props.compact ? 2 : 4, flexShrink: 0 }}>
      <If when={gitBusy() || gitActionBusy()}>
        <View style={{ paddingRight: 4 }}>
          <Spinner size={13} />
        </View>
      </If>
      <IconButton
        icon="download"
        size="sm"
        accessibilityLabel="git-pull"
        tooltip={tr("git.pull")}
        disabled={gitRepoState() !== "trusted" || gitActionBusy()}
        onPress={() => void pullCurrentBranch()}
      />
      <IconButton
        icon="upload"
        size="sm"
        accessibilityLabel="git-push"
        tooltip={tr("git.push")}
        disabled={gitRepoState() !== "trusted" || gitActionBusy()}
        onPress={() => void pushCurrentBranch()}
      />
      <If when={!hasRepositoryPicker()}>
        <IconButton
          icon="refresh"
          size="sm"
          accessibilityLabel="git-refresh"
          tooltip={tr("git.refreshRepo")}
          disabled={gitBusy() || gitActionBusy()}
          onPress={() => void rescanRepositories()}
        />
        <If when={gitCatalog()}>
          <IconButton size="sm" icon="plus" accessibilityLabel="git-add-repository"
            tooltip={tr("git.addRepository")} onPress={props.onAdd} />
        </If>
      </If>
    </View>
  );
}

/**
 * The checkout git refused because local changes would be overwritten: name
 * the files and offer Commit & switch, as the desktop's branch switcher does.
 */
function BranchSwitchBlockerBar() {
  return (
    <If when={branchSwitchBlocker()}>
      {blocker => (
        <FloatingNotice persistent tone="warning" accessibilityLabel="git-switch-blocker" group="git-switch-blocker"
          message={blocker().kind === "untracked"
            ? tr("git.switchBlockedUntracked", { branch: blocker().targetBranch })
            : tr("git.switchBlocked", { branch: blocker().targetBranch })}
          dismissLabel="git-switch-blocker-dismiss" onDismiss={dismissBranchSwitchBlocker}
          action={<View style={{ gap: space.sm }}>
            <Text style={{ ...textStyle("mono", { color: palette().textSecondary }), numberOfLines: 4 }}>
              {blocker().files.map(file => displayRepoFilePath(file)).join("\n")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
              <InputBox
                size="sm"
                value={switchCommitMessage()}
                placeholder={tr("git.commitPlaceholder")}
                accessibilityLabel="git-switch-commit-message"
                style={{ flex: 1, minWidth: 140 }}
                onChange={value => switchCommitMessage.set(value)}
                onSubmit={() => void commitAndSwitchBranch()}
              />
              <Button
                label={tr("git.commitAndSwitch")}
                variant="primary"
                size="xs"
                leadingIcon="git-commit"
                loading={gitActionBusy()}
                disabled={gitActionBusy() || !switchCommitMessage().trim()}
                accessibilityLabel="git-commit-and-switch"
                onPress={() => void commitAndSwitchBranch()}
              />
            </View>
          </View>} />
      )}
    </If>
  );
}

function RepositoryPicker(props: { adding: ReturnType<typeof signal<boolean>> }) {
  const adding = props.adding;
  const path = signal("");
  const entries = () => gitCatalog()?.repositories ?? [];
  const disabled = () => gitBusy() || gitActionBusy() || gitAiGenerating();
  const submit = async () => {
    if (!path().trim() || disabled()) return;
    await rescanRepositories(path().trim());
    if (!gitError()) {
      adding.set(false);
      path.set("");
    }
  };
  return (
    <View style={{ flexShrink: 0, paddingHorizontal: space.sm, paddingVertical: space.xs, gap: space.xs }}>
      <If when={hasRepositoryPicker()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <If when={entries().length > 0} else={<Text style={textStyle("caption")}>{tr("git.repositories")}</Text>}>
              <SelectDropdown<string>
                variant="ghost" size="sm" searchable={entries().length > 6}
                accessibilityLabel="git-repository-switcher"
                disabled={disabled() || entries().length === 1}
                value={currentRepository()?.id ?? ""}
                placeholder={tr("git.allRepositories")}
                options={[
                  ...(entries().length > 1 ? [{ value: "", label: tr("git.allRepositories") }] : []),
                  ...entries().map(repo => ({
                    value: repo.id, label: repo.worktree ? tr("git.linkedCheckout", { name: repo.label }) : repo.label,
                  })),
                ]}
                onChange={id => void chooseRepository(id)}
              />
            </If>
          </View>
          <IconButton size="sm" icon="refresh" accessibilityLabel="git-rescan" disabled={disabled()}
            tooltip={tr("git.rescan")} onPress={() => void rescanRepositories()} />
          <IconButton size="sm" icon="plus" accessibilityLabel="git-add-repository" disabled={disabled()}
            active={adding()} tooltip={tr("git.addRepository")} onPress={() => adding.update(value => !value)} />
        </View>
      </If>
      <If when={adding()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <InputBox size="sm" value={path()} onChange={path.set} accessibilityLabel="git-repository-path"
              placeholder={tr("git.relativeRepository")} onSubmit={() => void submit()} />
          </View>
          <Button size="sm" label={tr("common.add")} disabled={disabled() || !path().trim()}
            accessibilityLabel="git-add-repository-submit" onPress={() => void submit()} />
        </View>
      </If>
      <If when={gitCatalog()?.incomplete}>
        <Text style={textStyle("caption", { color: palette().textSecondary })}>{tr("git.partialScan")}</Text>
      </If>
    </View>
  );
}

function RepositoryChanges(props: { repo: GitRepositoryEntry }) {
  const expanded = signal(true);
  const snapshot = () => repositorySnapshots()[props.repo.path];
  const status = () => snapshot()?.status;
  const confirm = signal<SelectedGitFile | null>(null);
  const busy = () => gitActionBusy() || gitBusy();
  function fileRow(path: string, kind: SelectedGitFile["kind"], letter: string) {
    const staged = kind === "staged";
    const target = { path, kind, staged };
    const id = `${props.repo.id}-${kind}-${path}`;
    return <GitFileRow displayPath={path} letter={letter} selected={false}
      tone={staged ? "success" : kind === "conflict" ? "danger" : "warning"}
      rowLabel={`git-change-${id}`} disabled={busy()} touch={compactLayout()}
      primaryIcon={staged ? "arrow-left" : "plus"}
      primaryLabel={`git-toggle-${id}`} primaryTooltip={tr(staged ? "git.unstage" : "git.stageFile")}
      discardIcon={kind === "untracked" ? "trash" : "undo"}
      discardLabel={`git-discard-${id}`} discardTooltip={tr("common.discardChanges")}
      onSelect={() => void chooseRepository(props.repo.id, target)}
      onPrimaryAction={() => void (staged ? unstageGitFiles([path], props.repo) : stageGitFiles([path], false, props.repo))}
      onDiscard={() => confirm.set(target)}
    />;
  }
  return (
    <View style={{ gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <IconButton size="sm" icon={expanded() ? "chevron-down" : "chevron-right"}
          accessibilityLabel={`git-collapse-${props.repo.id}`} tooltip={props.repo.label}
          onPress={() => expanded.update(value => !value)} />
        <View role="button" accessibilityLabel={`git-repository-${props.repo.id}`}
          onPress={() => void chooseRepository(props.repo.id)}
          style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm,
            minHeight: layout.navItemHeight, paddingHorizontal: space.xs, borderRadius: radii.sm, cursor: "pointer" }}
          hoverStyle={{ backgroundColor: palette().panelHover }}>
          <Text style={{ ...textStyle("label"), flex: 1, minWidth: 0, fontWeight: uiFontWeight("600"),
            numberOfLines: 1, textOverflow: "ellipsis-middle" }}>{props.repo.label}</Text>
          <If when={props.repo.worktree}><Icon name="git-branch" size={14} color={palette().textMuted} /></If>
          <If when={status()}>
            {value => <>
              <Text style={{ ...textStyle("caption", { color: palette().textSecondary }), flexShrink: 1,
                numberOfLines: 1, textOverflow: "ellipsis-middle" }}>{value().current_branch}</Text>
              <Text style={textStyle("caption", { tabular: true })}>{formatCount(value().changed_file_count ?? 0)}</Text>
            </>}
          </If>
          <If when={!snapshot()}><Spinner size={12} /></If>
          <Icon name="chevron-right" size={12} color={palette().textMuted} />
        </View>
      </View>
      <If when={expanded()}>
        <If when={snapshot()?.error}>
          {message => <Text style={textStyle("caption", { color: palette().textSecondary })}>{localizeHostError(message())}</Text>}
        </If>
        <If when={confirm()}>
          {target => <InlineConfirmBar danger
            message={tr(target().kind === "untracked" ? "git.deleteUntrackedConfirm" : "git.discardEditsConfirm",
              { path: props.repo.label + "/" + target().path })}
            confirmLabel={tr(target().kind === "untracked" ? "common.delete" : "common.discard")}
            cancelLabel={tr("common.cancel")} onCancel={() => confirm.set(null)}
            onConfirm={() => { const file = target(); confirm.set(null); void discardGitFile(file, props.repo); }} />}
        </If>
        <If when={status()}>
          {value => <>
            <GitGroupRows items={value().conflicts ?? []} keyOf={path => path} testID={`conflicts-${props.repo.id}`}>
              {path => fileRow(path(), "conflict", "!")}
            </GitGroupRows>
            <GitGroupRows items={value().staged} keyOf={file => file.path + file.status} testID={`staged-${props.repo.id}`}>
              {file => fileRow(file().path, "staged", file().index_status || file().status)}
            </GitGroupRows>
            <GitGroupRows items={value().unstaged} keyOf={file => file.path + file.status} testID={`unstaged-${props.repo.id}`}>
              {file => fileRow(file().path, "unstaged", file().workdir_status || file().status)}
            </GitGroupRows>
            <GitGroupRows items={value().untracked} keyOf={path => path} testID={`untracked-${props.repo.id}`}>
              {path => fileRow(path(), "untracked", "?")}
            </GitGroupRows>
          </>}
        </If>
      </If>
    </View>
  );
}

function AllRepositories() {
  return <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }}
    contentStyle={{ padding: space.sm, gap: space.sm }}>
    <If when={gitTab() !== "working"}>
      <Text style={textStyle("caption", { color: palette().textSecondary })}>{tr("git.chooseRepository")}</Text>
    </If>
    <Each of={gitCatalog()?.repositories ?? []} key={repo => repo.path}>
      {repo => <If when={gitTab() === "working"} else={
        <Button size="sm" variant="ghost" label={repo().label} onPress={() => void chooseRepository(repo().id)} />
      }><RepositoryChanges repo={repo()} /></If>}
    </Each>
  </Scroll>;
}

export function GitScene(props: GitSceneProps = {}) {
  const addingRepository = signal(false);
  const toggleAddRepository = () => addingRepository.update(value => !value);
  const sceneWidth = createSceneWidth();
  // Width-driven: stacked (< 600px, narrow side AuxPane or phone) stacks header & list -> detail;
  // wide (>= 600px, including bottom-docked AuxPane & full-page) renders a single header row + side-by-side split.
  const narrow = () => sceneWidth.stacked();
  const scopeDevice = () => fleetDeviceById(deviceContext());
  const deviceOffline = () => deviceException(scopeDevice()?.state) === "offline";
  const deviceLabel = () => scopeDevice()?.name || tr("device.thisDevice");

  effect(() => {
    deviceContext();
    const ws = activeWorkspace();
    // Only the workspace (and device scope) re-runs this; the probe's own state does not.
    addingRepository.set(false);
    untracked(() => void syncGitWorkspace(ws));
  });
  // Live status while the scene is on screen: the host publishes every status
  // change (`git://status-changed`); the explorer watch it registers feeds the
  // working-tree side. Nothing here polls.
  effect(() => {
    deviceContext();
    if (!activeWorkspace()) return;
    untracked(() => ensureWorkspaceWatch());
  });
  cleanup(holdGitStatusWatch());

  return (
    <View
      onLayout={sceneWidth.onLayout}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        flexDirection: "column",
        backgroundColor: palette().canvas,
      }}
    >
      <If when={!props.compact}>
        <ToolPaneHeader />
      </If>
      <RemoteWorkspaceStatusBanner compact={props.compact} />
      <If when={deviceOffline()}>
        <FloatingNotice
          tone="warning"
          message={tr("pane.terminal.offline", { device: deviceLabel() })}
        />
      </If>
      <If when={hasRepositoryPicker() || addingRepository()}>
        <RepositoryPicker adding={addingRepository} />
      </If>
      <BranchSwitchBlockerBar />
      <If when={groupedChanges()} else={
      <If
        when={narrow()}
        else={
          <Toolbar size="sm" style={toolBarStyle()}
            leading={<>
              <GitBranchControls compact={props.compact} />
              <ToolbarSeparator />
              <View style={{ flex: 1, minWidth: 0 }}>
                <GitViewTabs options={gitTabs()} />
              </View>
            </>}
            trailing={<GitSyncActions compact={props.compact} onAdd={toggleAddRepository} />} />
        }
      >
        <View style={{ flexShrink: 0 }}>
          <Toolbar size="sm" style={toolBarStyle()}
            leading={<GitBranchControls compact />} trailing={<GitSyncActions compact onAdd={toggleAddRepository} />} />
          <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}>
            <GitViewTabs options={compactGitTabs()} />
          </View>
        </View>
      </If>

      }>
        <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}>
          <GitViewTabs options={compactGitTabs()} />
        </View>
      </If>
      <If when={gitRepoState() === "grouped"}><AllRepositories /></If>
      <If
        when={
          Boolean(gitError()) &&
          !newBranchOpen() &&
          !addWorktreeModalOpen() &&
          gitRepoState() !== "error"
        }
      >
        <FloatingNotice
          tone="danger"
          message={localizeHostError(gitError())}
          group="git-operation-error" onDismiss={() => gitError.set("")}
        />
      </If>

      <If when={Boolean(gitLiveNotice()) && gitRepoState() === "trusted"}>
        <FloatingNotice
          tone="info"
          message={gitLiveNotice()}
          actionLabel={tr("git.refreshRepo")}
          onAction={() => void refreshGitWorkbench()}
        />
      </If>

      <If when={gitNotice() && !gitError()}>
        <FloatingNotice
          tone="success"
          message={localizeHostError(gitNotice())}
          onDismiss={() => gitNotice.set("")}
        />
      </If>

      <If when={!activeWorkspace()}>
        <View
          style={{
            flex: 1,
            minHeight: 0,
            alignItems: "center",
            justifyContent: "center",
            padding: props.compact ? space.lg : space.xxl,
          }}
        >
          <EmptyStateCard
            icon="git-branch"
            title={tr("git.noWorkspaceTitle")}
            subtitle={tr("git.noWorkspaceSubtitle")}
          />
        </View>
      </If>

      <If when={Boolean(activeWorkspace()) && gitRepoState() === "probing"}>
        <View style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", gap: space.md }}>
          <Spinner size={20} />
          <Text style={{ ...textStyle("label", { color: palette().textMuted }) }}>
            {tr("git.inspecting")}
          </Text>
        </View>
      </If>

      <If when={Boolean(activeWorkspace()) && gitRepoState() === "error"}>
        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          smoothWheel
          style={{ flex: 1, minHeight: 0 }}
          contentStyle={{
            flexGrow: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: props.compact ? space.lg : space.xxl,
          }}
        >
          <View style={{ width: "100%", maxWidth: 520 }}>
            <EmptyStateCard
              icon="alert-circle"
              title={tr("git.inspectErrorTitle")}
              subtitle={gitError() ? localizeHostError(gitError()) : tr("git.inspectErrorFallback")}
              actionLabel={tr("common.retry")}
              onAction={() => void rescanRepositories()}
            />
          </View>
        </Scroll>
      </If>

      <If when={Boolean(activeWorkspace()) && gitRepoState() === "trust_required"}>
        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          smoothWheel
          style={{ flex: 1, minHeight: 0 }}
          contentStyle={{
            flexGrow: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: props.compact ? space.md : space.xxl,
          }}
        >
          <View style={{ width: "100%", maxWidth: 560 }}>
            <SectionCard
              title={tr("git.trustRequiredTitle")}
              subtitle={tr("git.trustRequiredSubtitle")}
            >
              <Text style={{ ...textStyle("label", { color: palette().textSecondary }) }}>
                {gitTrustReport()?.detail
                  ? localizeHostError(gitTrustReport()!.detail)
                  : tr("git.trustDetailFallback", {
                      path: repositoryRoot() || tr("terminal.thisWorkspace"),
                    })}
              </Text>
              <If when={gitTrustReport()?.manualCommand ?? ""}>
                {cmd => (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: space.sm,
                      padding: space.md,
                      borderRadius: radii.sm,
                      borderCurve: "continuous",
                      borderWidth: 1,
                      borderColor: palette().border,
                      backgroundColor: palette().inputBg,
                    }}
                  >
                    <Text
                      style={{
                        flex: 1,
                        minWidth: 0,
                        ...textStyle("mono", { color: palette().text }),
                        userSelect: "text",
                      }}
                    >
                      {cmd()}
                    </Text>
                    <IconButton
                      icon="copy"
                      size="xs"
                      tooltip={tr("git.copyCommand")}
                      accessibilityLabel="git-copy-trust-command"
                      onPress={() => {
                        void Clipboard.writeText(cmd())
                          .then(() => pushToast(tr("git.copiedTrustCommand"), "success"))
                          .catch(() => {});
                      }}
                    />
                  </View>
                )}
              </If>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                <Button
                  label={gitActionBusy() ? tr("git.trusting") : tr("git.trustRepo")}
                  variant="primary"
                  size="sm"
                  leadingIcon="shield"
                  loading={gitActionBusy()}
                  disabled={gitActionBusy()}
                  accessibilityLabel="git-trust-repo"
                  onPress={() => void trustCurrentRepository()}
                />
                <Button
                  label={tr("git.recheck")}
                  variant="secondary"
                  size="sm"
                  disabled={gitBusy()}
                  onPress={() => void rescanRepositories()}
                />
              </View>
            </SectionCard>
          </View>
        </Scroll>
      </If>

      <If when={Boolean(activeWorkspace()) && gitRepoState() === "not_a_repository"}>
        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          smoothWheel
          style={{ flex: 1, minHeight: 0 }}
          contentStyle={{
            flexGrow: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: props.compact ? space.lg : space.xxl,
          }}
        >
          <View style={{ width: "100%", maxWidth: 540, gap: space.md }}>
            <EmptyStateCard
              icon="git-branch"
              title={tr("git.notRepoTitle")}
              subtitle={tr(gitCatalog()?.incomplete ? "git.partialScan" : "git.notRepoSubtitle")}
              actionLabel={gitCatalog()?.incomplete || currentRepository() ? undefined : tr("git.initWithAgent")}
              onAction={() => void initializeRepositoryWithAgent()}
            />
            <View style={{ alignItems: "center" }}>
              <Button
                label={tr("git.checkAgain")}
                variant="secondary"
                size="sm"
                onPress={() => void rescanRepositories()}
              />
            </View>
          </View>
        </Scroll>
      </If>

      <If when={Boolean(activeWorkspace()) && gitRepoState() === "trusted"}>
        <View style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}>
          <If when={gitTab() === "working"}>
            <WorkingCopyView
              compact={narrow()}
              stacked={sceneWidth.stacked()}
              aux={props.compact}
            />
          </If>
          <If when={gitTab() === "branches"}>
            <BranchesView compact={narrow()} />
          </If>
          <If when={gitTab() === "history"}>
            <HistoryView compact={narrow()} stacked={sceneWidth.stacked()} />
          </If>
          <If when={gitTab() === "worktrees"}>
            <WorktreesView compact={narrow()} />
          </If>
          <If when={gitTab() === "pull-requests"}>
            <ReviewPlatformView compact={narrow()} />
          </If>
        </View>
      </If>

      <ModalDialog
        open={newBranchOpen()}
        title={tr("git.createBranchTitle")}
        subtitle={tr("git.createBranchSubtitle")}
        size="sm"
        onClose={() => closeCreateBranchModal()}
        footer={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("common.cancel")}
              variant="secondary"
              size="sm"
              onPress={() => closeCreateBranchModal()}
            />
            <Button
              label={tr("git.createAndCheckout")}
              variant="primary"
              size="sm"
              leadingIcon="git-branch"
              loading={gitActionBusy()}
              disabled={!newBranchName().trim() || gitActionBusy()}
              accessibilityLabel="git-create-branch-submit"
              onPress={() => void createGitBranch()}
            />
          </View>
        }
      >
        <View style={{ gap: space.md }}>
          <If when={gitError()}>
            {err => (
              <FloatingNotice
                tone="danger"
                message={localizeHostError(err())}
                group="git-operation-error" onDismiss={() => gitError.set("")}
              />
            )}
          </If>
          <InputBox
            label={tr("git.branchName")}
            value={newBranchName()}
            placeholder={tr("git.branchNamePlaceholder")}
            monospace={true}
            autoFocus={true}
            accessibilityLabel="git-new-branch-name"
            onChange={value => newBranchName.set(value)}
            onSubmit={() => {
              if (newBranchName().trim() && !gitActionBusy()) void createGitBranch();
            }}
          />
          <InputBox
            label={tr("git.startPoint")}
            value={newBranchStartPoint()}
            placeholder={tr("git.startPointPlaceholder")}
            monospace={true}
            accessibilityLabel="git-new-branch-start"
            onChange={value => newBranchStartPoint.set(value)}
            onSubmit={() => {
              if (newBranchName().trim() && !gitActionBusy()) void createGitBranch();
            }}
          />
        </View>
      </ModalDialog>

      <ModalDialog
        open={addWorktreeModalOpen()}
        title={tr("git.addWorktreeTitle")}
        subtitle={tr("git.addWorktreeSubtitle")}
        size="sm"
        onClose={() => closeAddWorktreeModal()}
        footer={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("common.cancel")}
              variant="secondary"
              size="sm"
              onPress={() => closeAddWorktreeModal()}
            />
            <Button
              label={tr("git.createWorktree")}
              variant="primary"
              size="sm"
              leadingIcon="folder-plus"
              loading={gitActionBusy()}
              disabled={!newWorktreeBranch().trim() || gitActionBusy()}
              accessibilityLabel="git-add-worktree-submit"
              onPress={() => void addGitWorktree()}
            />
          </View>
        }
      >
        <View style={{ gap: space.md }}>
          <If when={gitError()}>
            {err => (
              <FloatingNotice
                tone="danger"
                message={localizeHostError(err())}
                group="git-operation-error" onDismiss={() => gitError.set("")}
              />
            )}
          </If>
          <InputBox
            label={tr("git.branchName")}
            value={newWorktreeBranch()}
            placeholder={tr("git.branchNamePlaceholder")}
            monospace={true}
            autoFocus={true}
            accessibilityLabel="git-worktree-branch-name"
            onChange={value => newWorktreeBranch.set(value)}
            onSubmit={() => {
              if (newWorktreeBranch().trim() && !gitActionBusy()) void addGitWorktree();
            }}
          />
          <ToggleSwitch
            value={newWorktreeCreateBranch()}
            onChange={next => newWorktreeCreateBranch.set(next)}
            label={tr("git.createWorktreeBranch")}
            accessibilityLabel="git-worktree-create-branch"
          />
        </View>
      </ModalDialog>
    </View>
  );
}
