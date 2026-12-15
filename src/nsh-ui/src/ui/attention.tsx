// Attention components (visual spec §3 AttentionItem; ux-redesign §6).
//
// - `AttentionItem`: the item's shell, which a job card's pending prompt and
//   the session composer's prompt box draw. It owns the layout, the answered
//   fade and the unanswerable state; its slots take the controls.
// - `PromptAttention`: an `AttentionItem` for one `FleetPrompt`, with the
//   permission buttons or the question options, answered on the device that
//   asked (`attentionStore.answerPrompt`). Job cards and the session view draw
//   a prompt through it, so a prompt looks and answers the same everywhere.
// - `ReviewNotesBar`: the review-note count and "Send to agent".
//
// Display only: titles, reasons and answerability come from the backend; the
// only enum mapping here is a permission action to its verb.

import { Text, View, cleanup, signal, type JSX } from "nsh";
import {
  ANSWERED_HOLD_MS,
  answerPrompt,
  promptStatus,
  resetPromptStatus,
  type PermissionReply,
  type PromptAnswer,
} from "../attentionStore";
import { fleetDeviceById } from "../fleetStore";
import { lineCountOf } from "../format";
import { invokeCommand } from "../bridge";
import type { FleetPrompt } from "../fleetTypes";
import { tr } from "../i18n";
import { readQuestions, type QuestionAnswers, type QuestionDraft, type QuestionView } from "../questionDraft";
import { compactLayout, controlHeight, fontMono, layout, palette, radii, space, textLineHeight, textSize, textStyle } from "../theme";
import { DeviceBadge, StateMark, deviceException, type DeviceException, type MarkState } from "./fleet";
import { Icon } from "./icons";
import { MOTION_DURATION, MOTION_EASE_STANDARD, paintTransition, pressTransition, tactileActiveStyle } from "./motion";
import { AskUser } from "./AskUser";
import { Button, focusRingStyle } from "./primitives";

export { ANSWERED_HOLD_MS };

/** Where the item sits: its padding, frame and header follow (spec §3). */
export type AttentionPlacement = "card" | "composer";

export interface AttentionDevice {
  name: string;
  /** The form factor (`hostKind`); picks the glyph only. */
  kind?: string;
  exception?: DeviceException | null;
  exceptionDetail?: string;
  /** Opens the device page. */
  onPress?: () => void;
}

export interface AttentionItemProps {
  /** The mark on row 1; a prompt is `needs_you`. */
  state?: MarkState;
  device?: AttentionDevice | null;
  /** The session or job the request comes from (13/500). Row 1 only. */
  source?: string;
  /** Preformatted age on the right of row 1 ("2 min"). */
  age?: string;
  /**
   * Draws row 1 (mark, device, source, age). Defaults to `true`, except on a
   * card, whose own first rows already name the job and its device.
   */
  header?: boolean;
  /** The request, 14/400. Past 3 lines it collapses behind "Show all". */
  request?: string;
  /** A command or path, drawn in a mono 13 well under the request. */
  command?: string;
  /** Custom body after `request` / `command`. */
  children?: JSX.Element;
  /** Row 3: the answer controls (buttons, option rows, answer field). */
  actions?: JSX.Element;
  /** Draws "Open ›" at the end of row 3. */
  onOpen?: () => void;
  /** On a phone, "Show all" asks the screen for a sheet instead of expanding in place. */
  onShowAll?: () => void;
  /** Set once answered (here or elsewhere): the words shown instead of the actions ("Answered on {device}"). */
  answered?: string;
  /** Set when this client cannot answer: the reason replaces the actions, and only "Open" stays. */
  unanswerableReason?: string;
  /** One 12 line under row 3 ("Couldn't confirm. Try again."); `danger` unless `noticeTone` says otherwise. */
  notice?: string;
  noticeTone?: "danger" | "muted";
  placement?: AttentionPlacement;
  accessibilityLabel?: string;
  testID?: string;
}

const COLLAPSE_LINES = 3;
const COLLAPSE_CHARS = 280;

function needsCollapse(text: string): boolean {
  return text.length > COLLAPSE_CHARS || lineCountOf(text, COLLAPSE_LINES + 1) > COLLAPSE_LINES;
}

/** The indent of rows 2 and 3: the 16 mark box plus its 12 gap. */
export const ATTENTION_INDENT = 28;

/** Row 3's height: 28, 44 on a phone. */
export function attentionControlHeight(): number {
  return compactLayout() ? 44 : controlHeight.sm;
}

function MonoWell(props: { text: string; muted?: boolean }) {
  return (
    <View
      style={{
        alignSelf: "flex-start",
        maxWidth: "100%",
        paddingVertical: space.hair,
        paddingHorizontal: space.chip,
        borderRadius: radii.sm,
        borderCurve: "continuous",
        backgroundColor: palette().surfaceTertiary,
      }}
    >
      <Text
        style={{
          color: props.muted ? palette().textMuted : palette().text,
          fontFamily: fontMono(),
          fontSize: textSize(13),
          lineHeight: textLineHeight(13, 20 / 13),
          fontVariant: ["tabular-nums"],
          userSelect: "text",
          transitionProperty: "color",
          transitionDuration: MOTION_DURATION.popover,
          transitionTimingFunction: MOTION_EASE_STANDARD,
        }}
      >
        {props.text}
      </Text>
    </View>
  );
}

function OpenLink(props: { onOpen: () => void }) {
  return (
    <View
      role="button"
      accessibilityLabel={tr("common.open")}
      onPress={() => props.onOpen()}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: space.hair,
        minWidth: compactLayout() ? layout.touchTarget : undefined,
        minHeight: compactLayout() ? layout.touchTarget : controlHeight.sm,
        paddingHorizontal: space.sm,
        borderRadius: radii.md,
        borderCurve: "continuous",
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: palette().buttonSecondaryHover }}
      activeStyle={tactileActiveStyle(0.98)}
      focusVisibleStyle={focusRingStyle()}
    >
      <Text style={textStyle("label", { color: palette().textSecondary })}>{tr("common.open")}</Text>
      <Icon name="chevron-right" size={12} color={palette().textMuted} />
    </View>
  );
}

export function AttentionItem(props: AttentionItemProps) {
  const expanded = signal(false);
  const placement = () => props.placement ?? "composer";
  const header = () => props.header ?? placement() !== "card";
  const answered = () => Boolean(props.answered);
  const showAllVisible = () => !expanded() && needsCollapse(props.request ?? "");
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.source ?? props.request}
      style={{
        gap: space.sm,
        paddingVertical: space.md,
        paddingHorizontal: space.lg,
        borderRadius: placement() === "composer" ? radii.lg : 0,
        borderCurve: "continuous",
        borderWidth: placement() === "composer" ? 1 : 0,
        borderColor: palette().borderSubtle,
        backgroundColor: placement() === "composer" ? palette().canvas : undefined,
      }}
    >
      <If when={header()}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            minHeight: 20,
            gap: space.md,
            ...paintTransition(MOTION_DURATION.popover),
          }}
        >
          <StateMark state={answered() ? "done" : (props.state ?? "needs_you")} seen={answered()} />
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <If when={props.device}>
              {device => (
                <>
                  <DeviceBadge
                    name={device().name}
                    kind={device().kind}
                    exception={device().exception}
                    exceptionDetail={device().exceptionDetail}
                    onPress={device().onPress}
                    style={compactLayout() && device().onPress ? { minWidth: layout.touchTarget, height: layout.touchTarget } : undefined}
                  />
                  <If when={props.source ?? ""}>
                    <Text style={textStyle("caption")}>·</Text>
                  </If>
                </>
              )}
            </If>
            <If when={props.source ?? ""}>
              {source => (
                <Text
                  style={{
                    ...textStyle("label", { color: answered() ? palette().textMuted : palette().text }),
                    flexShrink: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                    ...paintTransition(MOTION_DURATION.popover),
                  }}
                >
                  {source()}
                </Text>
              )}
            </If>
          </View>
          <If when={props.age ?? ""}>
            {age => <Text style={{ ...textStyle("caption", { tabular: true }), flexShrink: 0 }}>{age()}</Text>}
          </If>
        </View>
      </If>
      <View style={{ paddingLeft: header() || placement() === "card" ? ATTENTION_INDENT : 0, gap: space.sm }}>
        <If when={props.request ?? ""}>
          {request => (
            <Text
              style={{
                ...textStyle("body", { color: answered() ? palette().textMuted : palette().text }),
                numberOfLines: showAllVisible() ? COLLAPSE_LINES : undefined,
                textOverflow: "ellipsis",
                userSelect: "text",
                transitionProperty: "color",
                transitionDuration: MOTION_DURATION.popover,
                transitionTimingFunction: MOTION_EASE_STANDARD,
              }}
            >
              {request()}
            </Text>
          )}
        </If>
        <If when={showAllVisible()}>
          <View
            role="button"
            accessibilityLabel={tr("inbox.showAll")}
            onPress={() => {
              if (compactLayout() && props.onShowAll) props.onShowAll();
              else expanded.set(true);
            }}
            style={{
              alignSelf: "flex-start",
              minHeight: compactLayout() ? layout.touchTarget : undefined,
              justifyContent: "center",
              borderRadius: radii.sm,
              cursor: "pointer",
              userSelect: "none",
              ...pressTransition(MOTION_DURATION.fast),
            }}
            activeStyle={tactileActiveStyle(0.98)}
            focusVisibleStyle={focusRingStyle()}
          >
            <Text style={textStyle("label", { color: palette().textSecondary })}>
              {tr("inbox.showAll")}
            </Text>
          </View>
        </If>
        <If when={props.command ?? ""}>{command => <MonoWell text={command()} muted={answered()} />}</If>
        {props.children}
        <If
          when={answered()}
          else={
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                minHeight: attentionControlHeight(),
                gap: space.sm,
              }}
            >
              <If when={props.unanswerableReason ?? ""} else={<>{props.actions}</>}>
                {reason => (
                  <Text style={{ ...textStyle("label", { color: palette().textSecondary }), fontWeight: "400", flexShrink: 1 }}>
                    {reason()}
                  </Text>
                )}
              </If>
              <If when={Boolean(props.onOpen)}>
                {/* Right-aligned on its line, also when row 3 wraps on a phone. */}
                <View style={{ marginLeft: "auto" }}>
                  <OpenLink onOpen={() => props.onOpen?.()} />
                </View>
              </If>
            </View>
          }
        >
          <View style={{ minHeight: attentionControlHeight(), justifyContent: "center" }}>
            <Text style={{ ...textStyle("caption"), ...paintTransition(MOTION_DURATION.popover) }}>{props.answered}</Text>
          </View>
        </If>
        <If when={!answered() && props.notice ? props.notice : ""}>
          {notice => (
            <Text
              style={textStyle("caption", {
                color: props.noticeTone === "muted" ? palette().textMuted : palette().danger,
              })}
            >
              {notice()}
            </Text>
          )}
        </If>
      </View>
    </View>
  );
}

// ── Prompts ──────────────────────────────────────────────────────────────────

interface PermissionPayload {
  action: string;
  resources: string[];
  saveResources: string[];
  shellPath: string;
  workdir: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readPermission(prompt: FleetPrompt): PermissionPayload {
  const payload = asRecord(prompt.payload);
  const metadata = asRecord(payload.displayMetadata ?? payload.display_metadata);
  const rawSave = payload.saveResources ?? payload.save_resources;
  return {
    action: typeof payload.action === "string" ? payload.action : "",
    resources: Array.isArray(payload.resources) ? payload.resources.map(String) : [],
    saveResources: Array.isArray(rawSave) ? rawSave.map(String) : [],
    shellPath: typeof metadata.shellPath === "string" ? metadata.shellPath : typeof metadata.shell_path === "string" ? metadata.shell_path : "",
    workdir: typeof metadata.workdir === "string" ? metadata.workdir : "",
  };
}

const RUN_ACTIONS = new Set(["bash", "execute", "run_command", "shell", "process.execute", "process.execute.read_only"]);
const EDIT_ACTIONS = new Set(["edit", "write", "write_file", "edit_file", "write_notebook"]);
const DELETE_ACTIONS = new Set(["delete", "delete_file"]);

/** Command-context scope detail for "Always allow" when the host bound the grant to shell/workdir/exec-plan. */
export function permissionAlwaysContext(prompt: FleetPrompt): string {
  const { action, resources, saveResources, shellPath, workdir } = readPermission(prompt);
  if (!RUN_ACTIONS.has(action)) return "";
  const isContextPlan =
    action === "process.execute" &&
    saveResources.some(entry => /^exec-plan:[a-f0-9]{64}$/.test(entry));
  const parts: string[] = [];
  if (shellPath) parts.push(shellPath);
  if (workdir) parts.push(workdir);
  if (parts.length > 0) return parts.join(" · ");
  if (isContextPlan && resources[0]) return resources[0];
  const nonPlan = saveResources.filter(entry => !entry.startsWith("exec-plan:"));
  return nonPlan.join(" · ");
}

/** The request line of a permission prompt (spec §4.3 `prompt.*`). */
export function permissionRequestText(prompt: FleetPrompt): { request: string; command: string } {
  const { action, resources } = readPermission(prompt);
  const command = resources.join("\n");
  if (RUN_ACTIONS.has(action)) return { request: tr("prompt.wantsRun"), command };
  if (EDIT_ACTIONS.has(action)) {
    return {
      request: resources.length > 1 ? tr("prompt.wantsEdit", { count: resources.length }) : tr("prompt.wantsEditOne"),
      command,
    };
  }
  if (DELETE_ACTIONS.has(action)) {
    return { request: tr("prompt.wantsAccess", { tool: tr("chat.tool.delete.done") }), command };
  }
  const tool = prompt.toolName || action || prompt.title;
  return { request: tool ? tr("prompt.wantsAccess", { tool }) : prompt.title, command };
}

function AttentionQuestion(props: {
  prompt: FleetPrompt;
  questions: QuestionView[];
  busy: boolean;
  submitting: boolean;
  onSubmit: (answers: QuestionAnswers) => void;
}) {
  const draft = signal<QuestionDraft>({});
  let started = false;
  return (
    <AskUser id={props.prompt.promptId} questions={props.questions} draft={draft()}
      busy={props.busy} submitting={props.submitting}
      onSubmit={props.onSubmit}
      onChange={update => {
        if (props.busy) return;
        draft.update(update);
        const { answerRoute, deviceId, sessionId, promptId } = props.prompt;
        if (started || !sessionId || (answerRoute && answerRoute !== "runtime")) return;
        started = true;
        void invokeCommand("start_user_question_interaction", { sessionId, toolId: promptId },
          deviceId ? { target: deviceId } : undefined).catch(() => { started = false; });
      }}
    />
  );
}

export interface PromptAttentionProps {
  prompt: FleetPrompt;
  placement?: AttentionPlacement;
  /** Row 1's source title; defaults to the prompt's backend title. */
  source?: string;
  /** Row 1's device; defaults to the navigator's row for `prompt.deviceId`. `null` draws none. */
  device?: AttentionDevice | null;
  age?: string;
  /** Draws "Open ›" (open the session or job). */
  onOpen?: () => void;
  /** Called once the device took the answer (raise the toast here). */
  onAnswered?: (answer: PromptAnswer) => void;
  /** Called after the answered hold (`ANSWERED_HOLD_MS`), when the item should leave. */
  onSettled?: () => void;
  onShowAll?: () => void;
  /**
   * Sends the answer instead of the default route (a store that keeps its own
   * copy of the prompt, such as the session view's `permissionStore`). It
   * rejects to report a failure.
   */
  send?: (prompt: FleetPrompt, answer: PromptAnswer) => Promise<void>;
  /** More controls after Deny (the session's "Reject with reason", "Allow all"). */
  extraActions?: JSX.Element;
  /** Drawn under the request (a reason field). */
  children?: JSX.Element;
  testID?: string;
}

function defaultDevice(prompt: FleetPrompt): AttentionDevice | null {
  const device = fleetDeviceById(prompt.deviceId);
  if (!device) return null;
  return {
    name: device.name,
    kind: device.hostKind,
    exception: deviceException(device.state),
  };
}

/**
 * One prompt, answerable in place. Permission: [Allow once] primary, Always
 * allow secondary, Deny ghost, spacer, "Open ›". Questions use the same
 * AskUser form as the session composer. The answer goes to the device that asked.
 */
export function PromptAttention(props: PromptAttentionProps) {
  const status = () => promptStatus(props.prompt);
  const phase = () => status()?.phase ?? null;
  const busy = () => phase() === "answering";
  const device = () => (props.device === undefined ? defaultDevice(props.prompt) : props.device);
  const isQuestion = () => props.prompt.kind === "question";
  const questions = () => (isQuestion() ? readQuestions(props.prompt.payload) : []);
  const permission = () => permissionRequestText(props.prompt);
  const alwaysContext = () => (isQuestion() ? "" : permissionAlwaysContext(props.prompt));
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    if (settleTimer) clearTimeout(settleTimer);
  });

  const finish = (answer: PromptAnswer, ok: boolean) => {
    if (!ok) return;
    props.onAnswered?.(answer);
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      props.onSettled?.();
    }, ANSWERED_HOLD_MS);
  };

  const reply = (value: PermissionReply) => {
    const answer: PromptAnswer = { kind: "permission", reply: value };
    void answerPrompt(props.prompt, answer, props.send).then(ok => finish(answer, ok));
  };

  const sendAnswers = (answers: QuestionAnswers) => {
    const answer: PromptAnswer = { kind: "question", answers };
    void answerPrompt(props.prompt, answer, props.send).then(ok => finish(answer, ok));
  };

  const notice = () => {
    switch (phase()) {
      case "unconfirmed":
        return tr("job.unconfirmed");
      case "changed":
        return tr("inbox.changed");
      case "held":
        return tr("inbox.heldOffline");
      case "error":
        return status()?.error ?? "";
      default:
        return "";
    }
  };

  const requestText = () => {
    if (!isQuestion()) return permission().request;
    if (!unanswerable() && phase() !== "answered") return "";
    const first = questions()[0];
    return first ? first.question || first.header : props.prompt.title;
  };

  const unanswerable = () =>
    props.prompt.answerable === false || (isQuestion() && questions().length === 0)
      ? tr("inbox.cantAnswer", { reason: props.prompt.unanswerableReason || tr("error.unsupported") })
      : "";

  return (
    <AttentionItem
      testID={props.testID ?? `prompt-${props.prompt.promptId}`}
      placement={props.placement}
      state="needs_you"
      device={device()}
      source={props.source ?? props.prompt.title}
      age={props.age}
      request={requestText()}
      command={isQuestion() ? undefined : permission().command || undefined}
      answered={phase() === "answered" ? (status()?.answeredLabel ?? tr("answered.here")) : undefined}
      unanswerableReason={unanswerable() || undefined}
      notice={notice() || undefined}
      noticeTone={phase() === "held" ? "muted" : "danger"}
      onOpen={props.onOpen}
      onShowAll={props.onShowAll}
      accessibilityLabel={props.source ?? props.prompt.title}
      children={
        <>
          <If when={alwaysContext()}>
            {ctx => (
              <Text
                testID={`prompt-always-context-${props.prompt.promptId}`}
                style={{
                  ...textStyle("caption", { color: palette().textMuted }),
                  fontFamily: fontMono(),
                  numberOfLines: 2,
                  textOverflow: "ellipsis",
                }}
              >
                {`${tr("prompt.always")}: ${ctx()}`}
              </Text>
            )}
          </If>
          {props.children}
        </>
      }
      actions={
        <If
          when={isQuestion()}
          else={
            <>
              <Button
                label={tr("prompt.allowOnce")}
                variant="primary"
                size="sm"
                accessibilityLabel={`allow-once-${props.prompt.promptId}`}
                loading={busy() && status()?.reply === "once"}
                disabled={busy() || phase() === "held"}
                style={compactLayout() ? { minHeight: layout.touchTarget, minWidth: layout.touchTarget } : undefined}
                onPress={() => reply("once")}
              />
              <Button
                label={tr("prompt.always")}
                tooltip={alwaysContext() ? `${tr("prompt.always")}: ${alwaysContext()}` : undefined}
                variant="secondary"
                size="sm"
                accessibilityLabel={`allow-always-${props.prompt.promptId}`}
                loading={busy() && status()?.reply === "always"}
                disabled={busy() || phase() === "held"}
                style={compactLayout() ? { minHeight: layout.touchTarget, minWidth: layout.touchTarget } : undefined}
                onPress={() => reply("always")}
              />
              <Button
                label={tr("prompt.deny")}
                variant="ghost"
                size="sm"
                accessibilityLabel={`deny-${props.prompt.promptId}`}
                loading={busy() && status()?.reply === "reject"}
                disabled={busy() || phase() === "held"}
                style={compactLayout() ? { minHeight: layout.touchTarget, minWidth: layout.touchTarget } : undefined}
                onPress={() => reply("reject")}
              />
              {props.extraActions}
              <If when={phase() === "changed" || phase() === "unconfirmed" || phase() === "error"}>
                <Button
                  label={tr("common.tryAgain")}
                  variant="ghost"
                  size="sm"
                  style={compactLayout() ? { minHeight: layout.touchTarget, minWidth: layout.touchTarget } : undefined}
                  onPress={() => resetPromptStatus(props.prompt)}
                />
              </If>
            </>
          }
        >
          <Each of={[props.prompt]} key={prompt => JSON.stringify([prompt.deviceId, prompt.sessionId, prompt.promptId, prompt.revision])}>
            {prompt => <AttentionQuestion prompt={prompt()} questions={questions()}
              busy={busy() || phase() === "held"} submitting={busy()} onSubmit={sendAnswers} />}
          </Each>
        </If>
      }
    />
  );
}

/** A preformatted short age ("2 min", "1 h") from the backend's `ageMs`. */
export function formatAge(ageMs: number | undefined): string {
  if (typeof ageMs !== "number" || !Number.isFinite(ageMs) || ageMs < 0) return "";
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return tr("time.now");
  if (minutes < 60) return tr("time.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr("time.hours", { count: hours });
  return tr("time.days", { count: Math.floor(hours / 24) });
}

// ── Review notes ─────────────────────────────────────────────────────────────

export interface ReviewNotesBarProps {
  count: number;
  onSend: () => void;
  sending?: boolean;
  testID?: string;
}

/** "{count} notes" + "Send to agent" in a radius-12 hairline box (spec §4.5). */
export function ReviewNotesBar(props: ReviewNotesBarProps) {
  return (
    <If when={props.count > 0}>
      <View
        testID={props.testID ?? "review-notes-bar"}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: 44,
          paddingHorizontal: space.md,
          borderRadius: radii.lg,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette().borderSubtle,
          backgroundColor: palette().canvas,
        }}
      >
        <Text style={{ ...textStyle("label", { color: palette().text, tabular: true }), flex: 1, minWidth: 0 }}>
          {props.count === 1 ? tr("reviewNotes.countOne") : tr("reviewNotes.count", { count: props.count })}
        </Text>
        <Button
          label={tr("reviewNotes.send")}
          variant="primary"
          size="sm"
          loading={props.sending}
          accessibilityLabel="review-notes-send"
          style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
          onPress={() => props.onSend()}
        />
      </View>
    </If>
  );
}
