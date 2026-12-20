import { computed, signal } from "nsh";
import { FlowBody, FlowCard, flowSize } from "@openbitfun/nsh-ui/conversation";
import * as flow from "@openbitfun/nsh-ui/flow-chat";
import { buildExecCommandCardModel, buildExecControlCardModel, buildWriteStdinCardModel } from "@openbitfun/flow-chat-presentation/exec/model";
import type { ExecScenarioStep } from "@openbitfun/flow-chat-presentation/scenarios";
import { buildExploreSummary } from "@openbitfun/flow-chat-presentation/explore";
import { formatSessionViewPreviewText } from "@openbitfun/flow-chat-presentation/text";
import { formatDesignLabNumber } from "../src/i18n/core.mjs";
import type { MessageKey } from "../src/i18n/messages";
import type { LabTranslate, NativeLabState } from "../src/nativeLabContract";
import { icons } from "./chrome";
import { checkGlyph, Code, CopyAction } from "./SpecimenTools";

export { FlowBody, FlowCard, flowSize };
export const branchGlyph = ["M4 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm0 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0ZM16 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0ZM6 8v8m12-8a6 6 0 0 1-6 6H6"];
const errorGlyph = ["M12 8v5m0 3h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z"];

export function ThinkingRow(props: { t: LabTranslate; active?: boolean; summary?: boolean; initialExpanded?: boolean }) {
  const manual = signal<boolean | undefined>(props.initialExpanded);
  const expanded = () => manual() ?? Boolean(props.active && !props.summary);
  return <flow.ThinkingBlock label={props.t(props.summary ? "flowChat.mock.thinkingSummary" : "flowChat.scenario.thinking")}
    reasoningKind={props.summary ? "summary" : "reasoning"} expanded={expanded()} onToggle={() => manual.set(!expanded())} streaming={props.active}>
    <FlowBody tone="secondary">{props.t(props.summary ? "flowChat.mock.summaryDetail" : "flowChat.mock.reasoning")}</FlowBody>
  </flow.ThinkingBlock>;
}

export const presentationTranslate = (t: LabTranslate) => (key: string, args?: Record<string, unknown>) =>
  t(`flowChat.${key}` as MessageKey, args as Record<string, string | number>);

export function ExploreRow(props: { t: LabTranslate; locale: NativeLabState["locale"]; active: boolean; initialExpanded?: boolean }) {
  const open = signal(Boolean(props.initialExpanded));
  const search = signal(false);
  const title = computed(() => buildExploreSummary({ readCount: 2, searchCount: 1, commandCount: 0 }, 3,
    presentationTranslate(props.t), value => formatDesignLabNumber(value, props.locale)));
  return <flow.ExploreGroup summary={title().summary} expanded={open()} streaming={props.active} onExpandedChange={open.set}>
    <FlowCard glyph={icons.search} label={props.t("flowChat.mock.search")} summary="session.user · src/pages"
      expanded={search()} onToggle={() => search.update(value => !value)}>
      <Code>src/pages/LoginPage.tsx · 42</Code><Code>const name = session.user.name;</Code>
    </FlowCard>
    <Each of={["src/pages/LoginPage.tsx", "src/pages/LoginPage.test.tsx"]}>{path =>
      <FlowCard glyph={icons.file} label={props.t("flowChat.mock.read")} summary={path()} />}</Each>
  </flow.ExploreGroup>;
}

export function TodoRow(props: { t: LabTranslate; finished: boolean; active: boolean; cancelled: boolean }) {
  return <flow.TodoToolCard title={props.t("flowChat.mock.plan")}
    status={props.cancelled ? "cancelled" : props.active ? "running" : "completed"} completedCount={props.finished ? 3 : 2} totalCount={3}
    summary={props.t(props.finished ? "flowChat.mock.planDone" : "flowChat.mock.planVerify")}
    items={[{ key: "diagnose", content: props.t("flowChat.mock.planDiagnose"), status: "completed" },
      { key: "fix", content: props.t("flowChat.mock.planFix"), status: "completed" },
      { key: "verify", content: props.t("flowChat.mock.planVerify"), status: props.finished ? "completed"
        : props.cancelled ? "cancelled" : props.active ? "in_progress" : "pending" }]} />;
}

export function FilePreview(props: { t: LabTranslate; path: string; label: string; additions?: number; deletions?: number; diff?: string;
  state?: string; interactive?: boolean }) {
  return <flow.FileDiffToolCard action={props.label} path={props.path} textPreview={props.diff} defaultExpanded={props.state === "expanded" || props.state === "error"}
    detailsAvailable={props.interactive !== false && Boolean(props.diff || props.state === "error")}
    status={props.state === "error" ? "error" : props.state === "loading" ? "running" : props.state === "confirmation" ? "pending_confirmation" : "completed"}
    statusLabel={props.state === "confirmation" ? props.t("flowChat.toolCards.approval.waiting") : undefined}
    error={props.state === "error" ? props.t("components.preview.flowChat.fileErrorMessage") : undefined}
    changeSummary={props.additions != null ? { label: props.t("flowChat.mock.changes"), additions: props.additions, deletions: props.deletions ?? 0 } : undefined}
    previewState={props.state === "hover" ? "hover" : undefined} />;
}

export type ScopeAnswer = "" | "frontend" | "inspect";
export function ScopeQuestion(props: { t: LabTranslate; answer: ScopeAnswer; submitted: boolean; onChange: (answer: ScopeAnswer) => void; onSubmit: () => void }) {
  const t = props.t;
  const options = [{ value: "frontend", label: t("flowChat.mock.frontend"), description: t("flowChat.mock.frontendDetail") },
    { value: "inspect", label: t("flowChat.mock.inspect"), description: t("flowChat.mock.inspectDetail") }];
  return <If when={props.submitted} else={<flow.AskUser
    questions={[{ id: "scope", label: t("flowChat.mock.questionTitle"), prompt: t("flowChat.mock.question"), options }]}
    answers={{ scope: props.answer ? [props.answer] : [] }} submitLabel={t("flowChat.mock.confirm")} onSubmit={props.onSubmit}
    onAnswersChange={(_, values) => { if (values[0] === "frontend" || values[0] === "inspect") props.onChange(values[0]); }} />}>
    <FlowCard glyph={checkGlyph} label={t("flowChat.mock.answerRecorded")} summary={t(props.answer === "inspect" ? "flowChat.mock.inspect" : "flowChat.mock.frontend")} />
  </If>;
}

export function ScenarioCommand(props: { t: LabTranslate; item: ExecScenarioStep["item"]; elapsed: number; initialExpanded?: boolean;
  interactive?: boolean; hover?: boolean }) {
  const expanded = signal(Boolean(props.initialExpanded));
  const t = presentationTranslate(props.t);
  const status = () => props.item.status;
  const running = () => ["preparing", "running", "streaming", "receiving"].includes(status());
  const model = computed(() => {
    const item = props.item;
    if (item.toolName === "WriteStdin") return buildWriteStdinCardModel(item, t);
    if (item.toolName === "ExecControl") return buildExecControlCardModel(item, t);
    return buildExecCommandCardModel(item, t);
  });
  const output = () => {
    if (status() === "completed") return formatSessionViewPreviewText(model().resultOutput);
    if (!running() && status() !== "cancelled") return "";
    const item = props.item;
    const logs = Array.isArray(item._progressLogs) ? item._progressLogs.filter(entry => typeof entry === "string").join("") : "";
    return logs || (typeof item._progressMessage === "string" ? item._progressMessage : "");
  };
  const notice = () => {
    if (status() === "error") return props.item.toolResult?.error || t("toolCards.terminal.executionFailed");
    if (status() === "cancelled" || status() === "rejected") return t(status() === "cancelled" ? "toolCards.terminal.cancelled" : "toolCards.terminal.rejected");
    if (output()) return "";
    if (status() === "completed") return model().resultNoticeText ?? model().noOutputText;
    if (status() === "pending_confirmation") return t("toolCards.approval.waiting");
    if (props.item.isParamsStreaming) return t("toolCards.terminal.receivingParams");
    return running() ? model().waitingText : "";
  };
  const name = () => model().primaryText || model().emptyText;
  const seconds = () => ((running() ? props.elapsed : props.item.toolResult?.duration_ms ?? props.item.durationMs ?? 0) / 1000).toFixed(1);
  return <flow.CommandToolCard action={model().actionLabel} command={name()} status={status()} statusLabel={status() === "pending_confirmation"
    ? t("toolCards.approval.waiting") : undefined} glyph={status() === "error" ? errorGlyph : icons.terminal}
    isExpanded={expanded()} onExpandedChange={expanded.set} detailsAvailable={props.interactive !== false}
    outputText={output()} previewState={props.hover ? "hover" : undefined}
    notice={status() !== "error" ? notice() || undefined : undefined} error={status() === "error" ? notice() : undefined}
    commandAction={<If when={!model().copyDisabled}><CopyAction t={props.t} label={props.t("flowChat.scenario.copy")} value={model().copyText}
      actionLabel={t("toolCards.execProcess.copyPrimary")} textLabel /></If>}
    outputAction={<If when={output()}>{value => <CopyAction t={props.t} label={props.t("flowChat.scenario.copy")} value={value()}
      actionLabel={props.t("flowChat.scenario.copy")} textLabel />}</If>}
    outputLabel={t("toolCards.execProcess.copyPrimary")}
    trailing={<If when={Number(seconds()) > 0}><Code>{seconds()} s</Code></If>}
    footerItems={[
      ...(model().workdir ? [{ label: t("toolCards.terminal.workingDirectory"), value: model().workdir }] : []),
      ...(model().sessionId != null ? [{ label: t("toolCards.execProcess.session"), value: "#" + model().sessionId }] : []),
      ...(model().remote ? [{ value: t("toolCards.execProcess.remote") }] : []),
      ...(model().exitCode != null ? [{ value: t("toolCards.terminal.exitCode", { code: model().exitCode }) }] : []),
      ...(model().wallTimeSeconds != null ? [{ value: t("toolCards.execProcess.wallTime", { seconds: model().wallTimeSeconds?.toFixed(3) }) }] : []),
    ]} />;
}
