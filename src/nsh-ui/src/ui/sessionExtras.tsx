// Session parity extras (wave 22 P5): the session goal strip, side questions,
// background commands, MCP prompts in the `/` list and MCP App panels. Each
// piece draws one backend owner's answer (see its store) for the open session
// on the device that runs it; SessionsScene mounts them in anchored slots.

import {
  cleanup,
  computed,
  effect,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  WebView,
  type JSX,
  type ViewRef,
  type WebViewRef,
} from "nsh";
import {
  backgroundCommandsTarget,
  backgroundInputDraft,
  backgroundOutputNotice,
  backgroundOutputOpen,
  backgroundOutputText,
  closeBackgroundOutput,
  controlBackgroundCommand,
  loadBackgroundCommands,
  openBackgroundOutput,
  runningBackgroundCommandsFor,
  selectBackgroundCommandsDialogTarget,
  sendBackgroundInput,
  type BackgroundCommand,
  type BackgroundCommandsTarget,
} from "../backgroundCommandsStore";
import { listenEvent, type EventMeta } from "../bridge";
import {
  openSideQuestion,
  sideQuestionOpen,
  subscribeSideQuestionEvents,
} from "../btwStore";
import { formatCount, formatPlural, formatTokens, type ToolCallView } from "../format";
import {
  clearSessionGoal,
  goalBusy,
  goalIsUnsupported,
  goalOf,
  loadSessionGoal,
  setSessionGoal,
  setSessionGoalStatus,
  subscribeGoalEvents,
  updateSessionGoalObjective,
  type GoalTarget,
  type SessionGoal,
} from "../goalStore";
import { localizeHostError, tr, type MessageKey } from "../i18n";
import {
  closeMcpApp,
  deliverScript,
  handleMcpAppMessage,
  MCP_APP_BRIDGE_SHIM,
  mcpAppDocument,
  mcpAppError,
  mcpAppFor,
  mcpAppLoading,
  mcpAppOpen,
  openMcpApp,
  type McpAppDescriptor,
} from "../mcpAppStore";
import {
  closeMcpPromptForm,
  fetchMcpPromptText,
  mcpPromptBusy,
  mcpPromptError,
  mcpPromptForm,
  mcpPromptValues,
  openMcpPromptForm,
  type McpPromptEntry,
} from "../mcpPromptsStore";
import {
  activeSessionDevice,
  activeSessionId,
  activeWorkspaceId,
  activeWorkspaceRoot,
  composerText,
} from "../state";
import {
  compactLayout,
  fontMono,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textStyle,
  uiFontWeight,
} from "../theme";
import { BrandSpinner, MOTION_DURATION, paintTransition, pressTransition, tactileActiveStyle, desktopWheelLineHeight } from "./motion";
import {
  FloatingNotice,
  DropdownMenu,
  ModalDialog,
  pushToast,
  type DropdownMenuItem,
} from "./overlays";
import { Button, IconButton, resolveTooltip, TextField, focusRingStyle } from "./primitives";
import { Icon } from "./icons";

function errorText(error: unknown): string {
  return localizeHostError(error instanceof Error ? error.message : String(error ?? ""));
}

function goalTarget(): GoalTarget | null {
  const sessionId = activeSessionId();
  if (!sessionId) return null;
  return { sessionId, deviceId: activeSessionDevice(), workspaceId: activeWorkspaceId() };
}

let extrasMountCount = 0;
const backgroundRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const watchedBackgroundTargets = new Set<() => BackgroundCommandsTarget | null>();
let extrasUnsubscribe: Array<() => void> = [];

/** Keeps one session pane's background commands loaded and refreshed live. */
export function watchPaneBackgroundCommands(target: () => BackgroundCommandsTarget | null): void {
  watchedBackgroundTargets.add(target);
  effect(() => {
    const current = target();
    if (current?.sessionId) void loadBackgroundCommands(current);
  });
  cleanup(() => {
    watchedBackgroundTargets.delete(target);
  });
}

/** Starts the shared session-extras event subscriptions; mounted once with the session scene. */
export function useSessionExtras(): void {
  subscribeGoalEvents();
  subscribeSideQuestionEvents();
  effect(() => {
    const target = mcpPromptTarget();
    if (target && !target.current()) closeTargetMcpPrompt();
  });
  cleanup(closeTargetMcpPrompt);
  extrasMountCount += 1;
  if (extrasMountCount === 1) {
    const refresh = (sessionId: string | null | undefined, origin: string) => {
      if (!sessionId) return;
      for (const readTarget of watchedBackgroundTargets) {
        const target = untracked(readTarget);
        if (!target || target.sessionId !== sessionId) continue;
        if (origin && target.deviceId && origin !== target.deviceId) continue;
        const key = `${target.deviceId}/${target.sessionId}`;
        if (backgroundRefreshTimers.has(key)) continue;
        const timer = setTimeout(() => {
          backgroundRefreshTimers.delete(key);
          const latest = untracked(readTarget);
          if (latest && `${latest.deviceId}/${latest.sessionId}` === key) {
            void loadBackgroundCommands(latest);
          }
        }, 600);
        backgroundRefreshTimers.set(key, timer);
      }
    };
    const refreshTurn = (payload: { sessionId?: string }, meta: EventMeta) => refresh(payload?.sessionId, meta.origin);
    extrasUnsubscribe = [
      listenEvent("agentic://tool-event", refreshTurn),
      listenEvent("agentic://dialog-turn-completed", refreshTurn),
      listenEvent<{ value?: { agent_session_id?: string | null } }>("backend-event-backgroundcommandlifecycle",
        (payload, meta) => refresh(payload?.value?.agent_session_id, meta.origin)),
    ];
  }
  cleanup(() => {
    extrasMountCount -= 1;
    if (extrasMountCount <= 0) {
      extrasMountCount = 0;
      for (const timer of backgroundRefreshTimers.values()) clearTimeout(timer);
      backgroundRefreshTimers.clear();
      for (const unsubscribe of extrasUnsubscribe) unsubscribe();
      extrasUnsubscribe = [];
    }
  });
}

// ── Goal ──────────────────────────────────────────────────────────────────────

const goalDialog = signal<"set" | "edit" | null>(null);
const goalDialogTarget = signal<GoalTarget | null>(null);
const goalDraft = signal("");
const goalError = signal("");

const GOAL_STATUS_KEYS: Record<string, MessageKey> = {
  active: "goal.status.active",
  paused: "goal.status.paused",
  blocked: "goal.status.blocked",
  usageLimited: "goal.status.usageLimited",
  budgetLimited: "goal.status.budgetLimited",
  complete: "goal.status.complete",
};

function goalStatusWord(goal: SessionGoal): string {
  const key = GOAL_STATUS_KEYS[goal.status];
  return key ? tr(key) : goal.status;
}

export function openGoalDialog(target = goalTarget()): void {
  if (!target) return;
  const goal = goalOf(target);
  goalDialogTarget.set(target);
  goalDraft.set(goal?.objective ?? "");
  goalError.set("");
  goalDialog.set(goal ? "edit" : "set");
}

async function submitGoal(): Promise<void> {
  const target = goalDialogTarget();
  const text = goalDraft().trim();
  if (!target || !text) return;
  try {
    if (goalDialog() === "edit") await updateSessionGoalObjective(target, text);
    else await setSessionGoal(target, text);
    goalDialog.set(null);
  } catch (error) {
    goalError.set(errorText(error));
  }
}

async function runGoalAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    pushToast(errorText(error), "error");
  }
}

function goalMenuItems(goal: SessionGoal, target: GoalTarget): DropdownMenuItem[] {
  const paused = goal.status === "paused";
  const done = goal.status === "complete";
  const items: DropdownMenuItem[] = [
    {
      id: "goal-edit",
      label: tr("goal.edit"),
      icon: "edit",
      accessibilityLabel: "goal-menu-edit",
      onSelect: () => openGoalDialog(target),
    },
  ];
  if (!done) {
    items.push(
      {
        id: "goal-pause",
        label: paused ? tr("goal.resume") : tr("goal.pause"),
        icon: paused ? "play" : "pause",
        accessibilityLabel: paused ? "goal-menu-resume" : "goal-menu-pause",
        onSelect: () => void runGoalAction(() => setSessionGoalStatus(target, paused ? "active" : "paused")),
      },
      {
        id: "goal-complete",
        label: tr("goal.markComplete"),
        icon: "check",
        accessibilityLabel: "goal-menu-complete",
        onSelect: () => void runGoalAction(() => setSessionGoalStatus(target, "complete")),
      },
    );
  }
  items.push({
    id: "goal-clear",
    label: tr("goal.clear"),
    icon: "trash",
    danger: true,
    separator: true,
    accessibilityLabel: "goal-menu-clear",
    onSelect: () => void runGoalAction(() => clearSessionGoal(target)),
  });
  return items;
}

const GOAL_TEMPLATE_KEYS: ReadonlyArray<MessageKey> = [
  "goal.template.fixTests",
  "goal.template.refactor",
  "goal.template.debug",
];

function goalStatusVisual(status: string): { icon: "circle-dot" | "pause" | "check" | "warning"; fg: string; bg: string } {
  if (status === "complete") {
    return { icon: "check", fg: palette().success, bg: palette().successSoft };
  }
  if (status === "paused") {
    return { icon: "pause", fg: palette().warning, bg: palette().warningSoft };
  }
  if (status === "blocked" || status === "usageLimited" || status === "budgetLimited") {
    return { icon: "warning", fg: palette().warning, bg: palette().warningSoft };
  }
  return { icon: "circle-dot", fg: palette().accent, bg: palette().accentSoft };
}

/** Borderless whisper-tinted goal band, integrated into the top of ChatComposer when `embedded`. */
export function GoalStrip(props: { target?: () => GoalTarget | null; prefix?: string; embedded?: boolean } = {}): JSX.Element {
  const goalMenuOpen = signal(false);
  const goalMenuAnchor = signal<ViewRef | null>(null);
  effect(() => {
    const target = props.target?.();
    if (target) void loadSessionGoal(target);
  });
  const current = computed(() => {
    const target = props.target ? props.target() : goalTarget();
    if (!target) return null;
    const goal = goalOf(target);
    return goal ? { goal, target } : null;
  });
  return (
    <If when={current()}>
      {entry => {
        const visual = () => goalStatusVisual(entry().goal.status);
        const paused = () => entry().goal.status === "paused";
        const done = () => entry().goal.status === "complete";
        const tokens = () => {
          const used = entry().goal.tokensUsed;
          return typeof used === "number" && used > 0 ? formatTokens(used) : "";
        };
        return (
          <View
            accessibilityLabel={(props.prefix ?? "") + "session-goal-strip"}
            style={props.embedded
              ? {
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                minHeight: compactLayout() ? layout.touchTarget : 38,
                paddingHorizontal: space.md,
                paddingVertical: space.chip,
                backgroundColor: visual().bg,
                ...paintTransition(MOTION_DURATION.fast),
              }
              : {
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                minHeight: space.x3l,
                paddingHorizontal: compactLayout() ? space.lg : space.xxl,
                backgroundColor: visual().bg,
              }}
          >
            <View
              role="button"
              accessibilityLabel={(props.prefix ?? "") + "session-goal-edit"}
              tooltip={resolveTooltip(tr("goal.edit"))}
              onPress={() => openGoalDialog(entry().target)}
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                borderRadius: radii.sm,
                cursor: "pointer",
                userSelect: "none",
              }}
              hoverStyle={{ opacity: 0.86 }}
              focusVisibleStyle={focusRingStyle()}
            >
              <Icon name={visual().icon} size={13} color={visual().fg} />
              <Text
                style={{
                  color: visual().fg,
                  fontSize: textSize(11),
                  lineHeight: textLineHeight(11, 1.3),
                  fontWeight: uiFontWeight("600"),
                  flexShrink: 0,
                }}
              >
                {tr("goal.label")}
              </Text>
              <Text
                style={{
                  ...textStyle("caption", { color: palette().text }),
                  fontWeight: uiFontWeight("500"),
                  flex: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {entry().goal.objective}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
              <Text
                style={{
                  color: visual().fg,
                  fontSize: textSize(11),
                  lineHeight: textLineHeight(11, 1.3),
                  fontWeight: uiFontWeight("500"),
                  flexShrink: 0,
                }}
              >
                {tokens() ? `${goalStatusWord(entry().goal)} · ${tokens()}` : goalStatusWord(entry().goal)}
              </Text>
              <If when={!compactLayout() && !done()}>
                <IconButton
                  icon={paused() ? "play" : "pause"}
                  size="xs"
                  variant="annotation"
                  disabled={goalBusy()}
                  tooltip={tr(paused() ? "goal.resume" : "goal.pause")}
                  accessibilityLabel={(props.prefix ?? "") + (paused() ? "session-goal-resume" : "session-goal-pause")}
                  onPress={() => void runGoalAction(() => setSessionGoalStatus(entry().target, paused() ? "active" : "paused"))}
                />
                <IconButton
                  icon="check"
                  size="xs"
                  variant="annotation"
                  disabled={goalBusy()}
                  tooltip={tr("goal.markComplete")}
                  accessibilityLabel={(props.prefix ?? "") + "session-goal-complete"}
                  onPress={() => void runGoalAction(() => setSessionGoalStatus(entry().target, "complete"))}
                />
              </If>
              <View ref={el => goalMenuAnchor.set(el)}>
                <IconButton
                  icon="more"
                  size="xs"
                  variant="annotation"
                  tooltip={tr("goal.actions")}
                  accessibilityLabel={(props.prefix ?? "") + "session-goal-menu"}
                  style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
                  onPress={() => goalMenuOpen.set(!goalMenuOpen())}
                />
              </View>
            </View>
            <DropdownMenu
              open={goalMenuOpen()}
              anchor={goalMenuAnchor()}
              items={goalMenuItems(entry().goal, entry().target)}
              placement={props.embedded ? "top" : "bottom"}
              align="end"
              onClose={() => goalMenuOpen.set(false)}
            />
          </View>
        );
      }}
    </If>
  );
}

/** Whether the open session's host can hold a goal (an older one says so instead). */
export function goalAvailable(): boolean {
  const target = goalTarget();
  return Boolean(target) && !goalIsUnsupported(target as GoalTarget);
}

function GoalDialog(): JSX.Element {
  return (
    <ModalDialog
      open={goalDialog() !== null}
      title={goalDialog() === "edit" ? tr("goal.editTitle") : tr("goal.setTitle")}
      subtitle={tr("goal.body")}
      size="md"
      accessibilityLabel="session-goal-dialog"
      onClose={() => goalDialog.set(null)}
      footer={
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <If when={goalDialog() === "edit"}>
              <Button
                label={tr("goal.clear")}
                variant="quiet"
                tone="danger"
                size="sm"
                disabled={goalBusy()}
                accessibilityLabel="session-goal-dialog-clear"
                onPress={() => {
                  const target = goalDialogTarget();
                  if (!target) return;
                  void runGoalAction(async () => {
                    await clearSessionGoal(target);
                    goalDialog.set(null);
                  });
                }}
              />
            </If>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button label={tr("common.cancel")} variant="secondary" size="sm" onPress={() => goalDialog.set(null)} />
            <Button
              label={goalDialog() === "edit" ? tr("common.save") : tr("goal.start")}
              variant="primary"
              size="sm"
              loading={goalBusy()}
              disabled={!goalDraft().trim()}
              accessibilityLabel="session-goal-save"
              onPress={() => void submitGoal()}
            />
          </View>
        </View>
      }
    >
      <View style={{ gap: space.md }}>
        <TextField
          autoFocus
          multiline
          minHeight={space.x6l}
          label={tr("goal.objective")}
          placeholder={tr("goal.placeholder")}
          value={goalDraft()}
          accessibilityLabel="session-goal-input"
          onChange={value => goalDraft.set(value)}
        />
        <If when={goalDialog() === "set"}>
          <View style={{ gap: space.xs }}>
            <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("goal.quickTemplates")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.chip }}>
              <Each of={GOAL_TEMPLATE_KEYS} key={key => key}>
                {key => (
                  <View
                    role="button"
                    accessibilityLabel={`goal-template-${key()}`}
                    onPress={() => {
                      goalDraft.set(tr(key()));
                      goalError.set("");
                    }}
                    style={{
                      paddingHorizontal: space.sm,
                      paddingVertical: space.xs + 1,
                      borderRadius: radii.pill,
                      borderCurve: "continuous",
                      backgroundColor: palette().surfaceTertiary,
                      cursor: "pointer",
                      userSelect: "none",
                      ...pressTransition(MOTION_DURATION.fast),
                    }}
                    hoverStyle={{ backgroundColor: palette().panelHover }}
                    activeStyle={tactileActiveStyle(0.97)}
                    focusVisibleStyle={focusRingStyle()}
                  >
                    <Text
                      style={{
                        color: palette().textSecondary,
                        fontSize: textSize(12),
                        lineHeight: textLineHeight(12, 1.35),
                        numberOfLines: 1,
                      }}
                    >
                      {tr(key())}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
        <If when={goalError()}>
          <FloatingNotice tone="danger" message={goalError()} />
        </If>
      </View>
    </ModalDialog>
  );
}

// Side questions (`/btw`) share the unified session pane/transcript/composer
// primitives in `SessionsScene.tsx` so primary, split, and `/btw` maintain one UI.
export { openSideQuestion, sideQuestionOpen };

// ── Background commands ───────────────────────────────────────────────────────

const backgroundListOpen = signal(false);

const BACKGROUND_STATUS_KEYS: Record<string, MessageKey> = {
  running: "background.status.running",
  exited: "background.status.exited",
  interrupted: "background.status.interrupted",
  killed: "background.status.killed",
  pruned: "background.status.pruned",
  failed: "background.status.exited",
};

function backgroundStatusWord(command: BackgroundCommand): string {
  if ((command.status === "exited" || command.status === "failed") && typeof command.exitCode === "number") {
    return tr("background.exitedWith", { code: command.exitCode });
  }
  const key = BACKGROUND_STATUS_KEYS[command.status];
  return key ? tr(key) : command.status;
}

export function BackgroundCommandsButton(props: {
  target?: () => BackgroundCommandsTarget | null;
  onFocusPane?: () => void;
} = {}): JSX.Element {
  const resolveTarget = (): BackgroundCommandsTarget | null => {
    if (props.target) return props.target();
    const id = activeSessionId();
    return id ? { sessionId: id, deviceId: activeSessionDevice() } : null;
  };
  const running = computed(() => runningBackgroundCommandsFor(resolveTarget()).length);
  const description = () => formatPlural(running(), "background.runningOne", "background.runningOther");
  return (
    <If when={Boolean(resolveTarget()?.sessionId) && running() > 0}>
      <Button
        testID="background-commands-button"
        leadingIcon="terminal"
        label={formatCount(running())}
        tooltip={description()}
        accessibilityLabel={description()}
        variant="secondary"
        size={compactLayout() ? "sm" : "xs"}
        style={compactLayout() ? { minWidth: layout.touchTarget, minHeight: layout.touchTarget } : undefined}
        onPress={() => {
          const target = resolveTarget();
          if (!target) return;
          props.onFocusPane?.();
          selectBackgroundCommandsDialogTarget(target);
          void loadBackgroundCommands(target);
          backgroundListOpen.set(true);
        }}
      />
    </If>
  );
}

function BackgroundCommandRow(props: { command: BackgroundCommand; target: BackgroundCommandsTarget | null }) {
  return (
    <View
      role="button"
      accessibilityLabel={`background-command-${props.command.execSessionId}`}
      onPress={() => void openBackgroundOutput(
        props.command,
        props.target?.deviceId ?? activeSessionDevice(),
        props.target?.sessionId,
      )}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        minHeight: compactLayout() ? layout.touchTarget : space.xxl + space.lg,
        paddingHorizontal: space.sm,
        borderRadius: radii.md,
        borderCurve: "continuous",
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: palette().panelHover }}
      activeStyle={tactileActiveStyle(0.985)}
      focusVisibleStyle={focusRingStyle()}
    >
      <Text
        style={{
          ...textStyle("mono", { color: palette().text }),
          fontFamily: fontMono(),
          flex: 1,
          minWidth: 0,
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {props.command.command}
      </Text>
      <Text style={textStyle("caption", { color: palette().textMuted, tabular: true })}>
        {backgroundStatusWord(props.command)}
      </Text>
    </View>
  );
}

function BackgroundCommandsDialog(): JSX.Element {
  const viewing = () => backgroundOutputOpen();
  const running = () => viewing()?.status === "running";
  const currentTarget = () => backgroundCommandsTarget();
  const runningList = computed(() => runningBackgroundCommandsFor(currentTarget()));
  return (
    <ModalDialog
      open={backgroundListOpen()}
      title={viewing() ? tr("background.outputTitle") : tr("background.title")}
      size="lg"
      height={viewing() ? 520 : undefined}
      scrollable={!viewing()}
      accessibilityLabel="background-commands-dialog"
      onClose={() => {
        closeBackgroundOutput();
        backgroundListOpen.set(false);
        selectBackgroundCommandsDialogTarget(null);
      }}
      footer={
        <If when={viewing()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("background.back")}
              variant="ghost"
              size="sm"
              leadingIcon="chevron-left"
              accessibilityLabel="background-output-back"
              onPress={() => closeBackgroundOutput()}
            />
            <View style={{ flex: 1 }} />
            <Button
              label={tr("background.interrupt")}
              variant="secondary"
              size="sm"
              disabled={!running()}
              accessibilityLabel="background-output-interrupt"
              onPress={() => void controlBackgroundCommand("interrupt").catch(error => pushToast(errorText(error), "error"))}
            />
            <Button
              label={tr("background.kill")}
              variant="danger"
              size="sm"
              disabled={!running()}
              accessibilityLabel="background-output-kill"
              onPress={() => void controlBackgroundCommand("kill").catch(error => pushToast(errorText(error), "error"))}
            />
          </View>
        </If>
      }
    >
      <If
        when={viewing()}
        else={
          <View style={{ gap: space.hair }}>
            <If when={runningList().length === 0}>
              <Text style={textStyle("body", { color: palette().textSecondary })}>{tr("background.none")}</Text>
            </If>
            <Each of={runningList()} key={command => `${command.remote}:${command.execSessionId}`}>
              {command => <BackgroundCommandRow command={command()} target={currentTarget()} />}
            </Each>
          </View>
        }
      >
        {command => (
          <View style={{ flex: 1, minHeight: 0, gap: space.md }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
              <Text
                style={{
                  ...textStyle("mono", { color: palette().text }),
                  fontFamily: fontMono(),
                  flex: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {command().command}
              </Text>
              <Text style={textStyle("caption", { color: palette().textMuted })}>{backgroundStatusWord(command())}</Text>
            </View>
            <Scroll
              wheelLineHeight={desktopWheelLineHeight()}
              smoothWheel
              style={{
                flex: 1,
                minHeight: 0,
                borderRadius: radii.md,
                backgroundColor: palette().surfaceTertiary,
              }}
              scrollbar={true}
            >
              <Text
                accessibilityLabel="background-output-text"
                style={{
                  ...textStyle("monoBlock", { color: palette().text }),
                  fontFamily: fontMono(),
                  padding: space.md,
                  userSelect: "text",
                }}
              >
                {backgroundOutputText() || tr("background.noOutput")}
              </Text>
            </Scroll>
            <If when={running()}>
              <TextField
                monospace
                placeholder={tr("background.inputPlaceholder")}
                value={backgroundInputDraft()}
                accessibilityLabel="background-output-input"
                onChange={value => backgroundInputDraft.set(value)}
                onSubmit={text => void sendBackgroundInput(text).catch(error => pushToast(errorText(error), "error"))}
              />
            </If>
            <If when={backgroundOutputNotice()}>
              <FloatingNotice tone="info" message={errorText(backgroundOutputNotice())} />
            </If>
          </View>
        )}
      </If>
    </ModalDialog>
  );
}

// ── MCP prompts ───────────────────────────────────────────────────────────────

interface McpPromptTarget {
  deviceId: string;
  current: () => boolean;
  insert: (text: string) => void;
}

const mcpPromptTarget = signal<McpPromptTarget | null>(null);

function closeTargetMcpPrompt(): void {
  mcpPromptTarget.set(null);
  closeMcpPromptForm();
}

async function usePrompt(entry: McpPromptEntry, values: Record<string, string> = {}): Promise<void> {
  const target = mcpPromptTarget();
  if (!target?.current() || mcpPromptBusy()) return;
  const current = () => mcpPromptTarget() === target && target.current();
  mcpPromptBusy.set(true);
  try {
    const text = await fetchMcpPromptText(entry, target.deviceId, values);
    if (!current()) return;
    closeTargetMcpPrompt();
    target.insert(text);
  } catch (error) {
    if (!current()) return;
    if (mcpPromptForm()) mcpPromptError.set(errorText(error));
    else pushToast(errorText(error), "error");
  } finally {
    if (mcpPromptTarget() === target) mcpPromptBusy.set(false);
  }
}

/** Picks a prompt: one with arguments opens its form, one without fills the composer. */
export function chooseMcpPrompt(entry: McpPromptEntry, target: McpPromptTarget): void {
  closeTargetMcpPrompt();
  mcpPromptTarget.set(target);
  if (entry.arguments.length > 0) openMcpPromptForm(entry);
  else void usePrompt(entry);
}

function McpPromptDialog(): JSX.Element {
  const entry = () => mcpPromptForm();
  const missing = () =>
    (entry()?.arguments ?? []).some(argument => argument.required && !(mcpPromptValues()[argument.name] ?? "").trim());
  return (
    <ModalDialog
      open={entry() !== null}
      title={entry()?.title ?? entry()?.name ?? ""}
      subtitle={entry() ? tr("mcpPrompts.from", { server: entry()?.serverName ?? "" }) : undefined}
      size="md"
      accessibilityLabel="mcp-prompt-dialog"
      onClose={closeTargetMcpPrompt}
      onSubmit={() => {
        const current = entry();
        if (current && !missing() && !mcpPromptBusy()) void usePrompt(current, mcpPromptValues());
      }}
      footer={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button label={tr("common.cancel")} variant="secondary" size="sm" onPress={closeTargetMcpPrompt} />
          <Button
            label={tr("mcpPrompts.insert")}
            variant="primary"
            size="sm"
            loading={mcpPromptBusy()}
            disabled={missing()}
            accessibilityLabel="mcp-prompt-insert"
            onPress={() => {
              const current = entry();
              if (current) void usePrompt(current, mcpPromptValues());
            }}
          />
        </View>
      }
    >
      <View style={{ gap: space.md }}>
        <If when={entry()?.description ?? ""}>
          {text => <Text style={textStyle("body", { color: palette().textSecondary })}>{text()}</Text>}
        </If>
        <Each of={entry()?.arguments ?? []} key={argument => argument.name}>
          {argument => (
            <TextField
              label={argument().required ? `${argument().title ?? argument().name} *` : (argument().title ?? argument().name)}
              hint={argument().description}
              value={mcpPromptValues()[argument().name] ?? ""}
              accessibilityLabel={`mcp-prompt-arg-${argument().name}`}
              onChange={value => mcpPromptValues.set({ ...mcpPromptValues(), [argument().name]: value })}
            />
          )}
        </Each>
        <If when={mcpPromptError()}>
          <Text style={textStyle("caption", { color: palette().danger })}>{mcpPromptError()}</Text>
        </If>
      </View>
    </ModalDialog>
  );
}

// ── MCP App panels ────────────────────────────────────────────────────────────

const appDescriptors = signal<Record<string, McpAppDescriptor | null>>({});
const pendingAppLookups = new Set<string>();

/** "Open app" on a finished MCP tool call whose tool declares a UI; nothing otherwise. */
export function McpAppLauncher(props: { call: ToolCallView; cardId: string; deviceId?: () => string }): JSX.Element {
  const done = computed(() => props.call.status === "completed" || props.call.success === true);
  const device = () => (props.deviceId ? props.deviceId() : activeSessionDevice());
  const key = computed(() => `${device()}/${props.cardId}`);
  effect(() => {
    if (!done()) return;
    const currentKey = key();
    const currentDevice = device();
    const call = props.call;
    if (currentKey in untracked(appDescriptors) || pendingAppLookups.has(currentKey)) return;
    pendingAppLookups.add(currentKey);
    void mcpAppFor(call, currentDevice)
      .then(found => {
        appDescriptors.set({ ...untracked(appDescriptors), [currentKey]: found });
      })
      .catch(() => undefined)
      .finally(() => {
        pendingAppLookups.delete(currentKey);
      });
  });
  return (
    <If when={done() ? (appDescriptors()[key()] ?? null) : null}>
      {descriptor => (
        <Button
          label={tr("mcpApp.open")}
          variant="secondary"
          size="sm"
          leadingIcon="layout-grid"
          accessibilityLabel={`mcp-app-open-${props.cardId}`}
          style={{
            alignSelf: "flex-start",
            minHeight: compactLayout() ? layout.touchTarget : undefined,
          }}
          onPress={() => void openMcpApp(descriptor())}
        />
      )}
    </If>
  );
}

function McpAppPanel(): JSX.Element {
  let frame: WebViewRef | null = null;
  const post = (message: unknown) => frame?.injectJavaScript(deliverScript(message));
  return (
    <ModalDialog
      open={mcpAppOpen() !== null}
      title={tr("mcpApp.title")}
      subtitle={mcpAppOpen()?.toolName}
      size="lg"
      height={
        mcpAppDocument()
          ? Math.min(Math.max(mcpAppDocument()!.height ?? 420, 160), compactLayout() ? 420 : 540) + 116
          : undefined
      }
      scrollable={!mcpAppDocument()}
      accessibilityLabel="mcp-app-panel"
      onClose={() => closeMcpApp()}
    >
      <View style={{ flex: mcpAppDocument() ? 1 : undefined, minHeight: 0, gap: space.sm }}>
        <If when={mcpAppLoading()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs }}>
            <BrandSpinner variant="matrix" size={12} color={palette().accent} />
            <Text style={textStyle("label", { color: palette().textMuted })}>{tr("mcpApp.loading")}</Text>
          </View>
        </If>
        <If when={mcpAppError()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text accessibilityLabel="mcp-app-error" style={{ ...textStyle("label", { color: palette().textSecondary }), flex: 1, minWidth: 0 }}>
              {mcpAppError() === "empty" ? tr("mcpApp.empty") : tr("mcpApp.failed", { error: errorText(mcpAppError()) })}
            </Text>
            <If when={mcpAppOpen()}>
              {current => (
                <Button
                  label={tr("common.tryAgain")}
                  variant="ghost"
                  size="sm"
                  style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
                  onPress={() => void openMcpApp(current())}
                />
              )}
            </If>
          </View>
        </If>
        <If when={mcpAppDocument()}>
          {document => (
            <WebView
              ref={node => {
                frame = node;
              }}
              accessibilityLabel="mcp-app-frame"
              html={document().html}
              incognito
              injectedJavaScriptBeforeContentLoaded={MCP_APP_BRIDGE_SHIM}
              onMessage={event =>
                void handleMcpAppMessage(event.data, post, {
                  hostVersion: "2.0",
                  onMessage: text => {
                    composerText.set(text);
                    closeMcpApp();
                  },
                })
              }
              onError={event => mcpAppError.set(event.message || "error")}
              style={{
                flex: 1,
                minHeight: 0,
                alignSelf: "stretch",
                backgroundColor: palette().canvas,
                borderRadius: radii.md,
                overflow: "hidden",
              }}
            />
          )}
        </If>
      </View>
    </ModalDialog>
  );
}

/** Every dialog of this module; mounted once by the session scene. */
export function SessionExtrasDialogs(): JSX.Element {
  return (
    <>
      <GoalDialog />
      <BackgroundCommandsDialog />
      <McpPromptDialog />
      <McpAppPanel />
    </>
  );
}

/**
 * `/goal <objective>` and `/btw <question>` typed in the composer; the host's
 * own session commands come first, so these run only when it offers neither.
 */
export function runExtrasCommand(text: string, target: (GoalTarget & { workspacePath?: string | null }) | null = goalTarget()): boolean {
  const match = /^\/(goal|btw)(?:\s+([\s\S]+))?$/i.exec(text.trim());
  if (!match || !target) return false;
  const cmd = match[1]!.toLowerCase();
  const body = (match[2] ?? "").trim();
  if (cmd === "goal") {
    if (!body || /^edit$/i.test(body)) {
      openGoalDialog(target);
    } else if (/^clear$/i.test(body)) {
      void clearSessionGoal(target).catch(error => pushToast(errorText(error), "error"));
    } else if (/^pause$/i.test(body)) {
      void setSessionGoalStatus(target, "paused").catch(error => pushToast(errorText(error), "error"));
    } else if (/^resume$/i.test(body)) {
      void setSessionGoalStatus(target, "active").catch(error => pushToast(errorText(error), "error"));
    } else {
      void setSessionGoal(target, body).catch(error => pushToast(errorText(error), "error"));
    }
    return true;
  }
  const parent = { ...target, workspacePath: target.workspacePath ?? (activeWorkspaceRoot() || null) };
  openSideQuestion(parent, body);
  return true;
}
