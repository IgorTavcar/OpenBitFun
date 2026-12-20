import { signal, View } from "nsh";
import { ComposerInput } from "@openbitfun/nsh-ui";
import { Button, Glyph, IconButton, Select, StatusPill, token } from "@openbitfun/nsh-ui";
import * as flow from "@openbitfun/nsh-ui/flow-chat";
import { componentRegistry, type ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import { execScenarios, type ExecScenario } from "@openbitfun/flow-chat-presentation/scenarios";
import { buildContextLoadSummary } from "@openbitfun/flow-chat-presentation/context-load";
import { formatDesignLabNumber } from "../src/i18n/core.mjs";
import { getComponentDescription } from "../src/i18n/componentMetadata";
import type { MessageKey } from "../src/i18n/messages";
import type { LabAppearance, LabTranslate, NativeLabState } from "../src/nativeLabContract";
import { mockToolCoverage } from "../src/preview/flowChatMockToolsData";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { branchGlyph, ExploreRow, FilePreview, FlowBody, FlowCard, flowSize, presentationTranslate, ScenarioCommand, ThinkingRow } from "./ConversationCards";
import { ConversationTool, ConversationToolNotice } from "./ConversationTools";
import { FormDisclosure } from "./PatternConfiguration";
import { Code, rule } from "./SpecimenTools";
import { ReferenceWorkbench } from "./ReferenceWorkbench";

type Locale = NativeLabState["locale"];
type Specimen = { t: LabTranslate; locale: Locale; state: string; interactive: boolean };
const plus = ["M12 5v14M5 12h14"];
const send = ["M12 19V5m-7 7 7-7 7 7"];
const mic = ["M9 9V4a3 3 0 1 1 6 0v5a3 3 0 0 1-6 0Zm-4 0a7 7 0 1 0 14 0m-7 7v5m-4 0h8"];
const deleteGlyph = ["M4 7h16m-10-3h4m-8 3 1 13h10l1-13M10 11v5m4-5v5"];
const row = () => ({ minWidth: 0, flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: space(2) });
const example = (t: LabTranslate, key: string) => t(`components.preview.flowChat.${key}` as MessageKey);
const flowComponents = componentRegistry.filter(item => item.category === "flow-chat");

export function FlowReference(props: { meta: ComponentMeta; nav: LabNavigationProps; locale: Locale; appearance: LabAppearance }) {
  const preview = (state: string, interactive: boolean) => <FlowPreview t={props.nav.t} locale={props.locale} name={props.meta.name} state={state} interactive={interactive} />;
  const code = 'import { ' + props.meta.name + ' } from "@openbitfun/nsh-ui/flow-chat";\n\n<' + props.meta.name + ' {...props} />';
  return <ReferenceWorkbench meta={props.meta} nav={props.nav} appearance={props.appearance} render={preview} code={code}
    extra={<FormDisclosure label={props.nav.t("components.flowChat.templatesTitle")}><ToolReference nav={props.nav} locale={props.locale} /></FormDisclosure>} />;
}

export function FlowPreview(props: Specimen & { name: string }) {
  const t = props.t;
  const match = mockToolCoverage.find(entry => entry.component === props.name &&
    (props.name !== "FileOperationToolCard" || entry.tool === "Edit"));
  if (match) return <ConversationTool t={t} entry={match} state={props.state} interactive={props.interactive} />;
  switch (props.name) {
    case "AskUser": return <AskUserExample {...props} />;
    case "ChatComposer": return <ComposerExample {...props} />;
    case "FlowChatTurnMetrics": return <MetricsExample {...props} />;
    case "ThinkingBlock": return <ThinkingRow t={t} active={props.state === "streaming"} summary={props.state === "summary"}
      initialExpanded={props.state === "expanded" || props.state === "streaming"} />;
    case "ExploreGroup": return <ExploreRow t={t} locale={props.locale} active={props.state === "streaming"} initialExpanded={props.state === "expanded"} />;
    case "FlowGroup": case "ContextLoadGroup": return <GroupExample {...props} context={props.name === "ContextLoadGroup"} />;
    case "FlowChatRuntimeStatus": return <flow.FlowChatRuntimeStatus label={t("flowChat.scenario.runtime")} visible={props.state !== "hidden"} />;
    case "ToolRelationRow": return <flow.ToolRelationRow label={t("flowChat.toolCards.interaction.currentSession") + " → Maintainer"}
      summary={t("flowChat.toolCards.interaction.messageSent")} />;
    case "AmbientToolCard": case "ProminentToolCard": return <FrameworkExample {...props} prominent={props.name === "ProminentToolCard"} />;
    case "DefaultToolCard": return <flow.DefaultToolCard status="completed" defaultExpanded={props.state === "expanded"} toolName="UnregisteredTool"
      summary="Contract verified" inputLabel="Input" inputPreview={'{ "scope": "flow-chat" }'} resultLabel="Result" resultPreview="Contract verified" />;
    case "GitToolCard": return <flow.GitToolCard status={props.state === "loading" ? "running" : props.state === "error" ? "error" : "completed"}
      defaultExpanded={props.state === "expanded"} action="Git:" command="git diff --stat" stdout="21 files changed, 842 insertions(+), 517 deletions(-)" />;
    case "TerminalControlToolCard": return <flow.TerminalControlToolCard action="TerminalControl"
      status={props.state === "loading" ? "running" : props.state === "error" ? "error" : "completed"}
      summary={example(t, props.state === "loading" ? "running" : props.state === "error" ? "failed" : "completed")} />;
  }
}

function GroupExample(props: Specimen & { context: boolean }) {
  const Group = props.context ? flow.ContextLoadGroup : flow.FlowGroup;
  const open = signal(["expanded", "file-expanded", "file-error"].includes(props.state));
  const t = presentationTranslate(props.t);
  const num = (value: number) => formatDesignLabNumber(value, props.locale);
  const file = props.state.startsWith("file-");
  const title = () => file ? t("fileEditGroup.label", { count: num(3) }) : buildContextLoadSummary(2, t, num).summary;
  return <Group summary={title()} streaming={props.state === "streaming"}
    expanded={open()} onExpandedChange={props.interactive ? open.set : undefined}>
    <If when={file} else={<>
      <FlowCard glyph={icons.book} label="Skill" summary="frontend-design" />
      <FlowCard glyph={icons.search} label="GetToolSpec" summary="WebSearch" />
    </>}>
      <Each of={[1, 2, 3]}>{number => <FilePreview t={props.t} path="src/components/Editor.tsx" label={t("fileEditGroup.revision", { count: num(number()) })}
        additions={number() * 3} deletions={number()} state={props.state === "file-error" && number() === 3 ? "error" : "default"}
        diff="- legacy shell\n+ public component" interactive={props.interactive} />}</Each>
    </If>
  </Group>;
}

function FrameworkExample(props: Specimen & { prominent: boolean }) {
  const title = () => example(props.t, props.prominent ? "runCommand" : "readFile");
  const command = 'curl -s -o /dev/null -w "HTTP %{http_code}" https://openbitfun.com';
  const state = props.state;
  const Component = props.prominent ? flow.ProminentToolCard : flow.AmbientToolCard;
  return <Component action={title()} summary={props.prominent ? command : "src/nsh-ui/src/ui/toolCards.tsx"}
    glyph={props.prominent ? icons.terminal : icons.file} defaultExpanded={state === "expanded"} detailsAvailable={props.interactive}
    status={state === "loading" ? "running" : state === "error" ? "error" : state === "confirmation" ? "pending_confirmation" : "completed"}>
    <FlowBody>HTTP 200 · size=2,486 bytes</FlowBody><FlowBody>{example(props.t, "completed")}</FlowBody>
  </Component>;
}

function AskUserExample(props: Specimen) {
  const text = (key: string) => example(props.t, "askUser" + key);
  const state = props.state;
  const startsSelected = ["completed", "submitted", "selected", "submitting", "disabled"].includes(state);
  const answer = signal(startsSelected ? "beta" : "");
  const custom = signal("");
  const submitted = signal(state === "submitted" || state === "completed");
  const options = [
    { value: "beta", label: "v0.2.19-beta.1 (Recommended)", description: text("BetaDescription") },
    { value: "stable", label: "v0.2.18", description: text("StableDescription") },
    { value: "nightly", label: text("Nightly"), description: text("NightlyDescription") },
  ];
  const question = { id: "version", prompt: text("Question"), options,
    customOption: { value: "other", label: text("Other"), description: text("OtherDescription"),
      inputLabel: text("OtherInputLabel"), placeholder: text("OtherPlaceholder") } };
  return <flow.AskUser questions={state === "loading" || state === "error" ? [] : [question]}
    answers={{ version: answer() ? [answer()] : [] }} customAnswers={{ version: custom() }}
    onAnswersChange={(_, values) => answer.set(values[0] ?? "")} onCustomAnswerChange={(_, value) => custom.set(value)}
    disabled={state === "disabled" || !props.interactive} submitLabel={text("Submit")} submittingLabel={text("Submitting")}
    onSubmit={() => submitted.set(true)}
    state={submitted() ? "submitted" : state === "error" || state === "loading" || state === "submitting" ? state : "asking"}
    statusLabel={state === "error" ? text("Error") : state === "loading" ? text("Loading") : submitted() ? text("SummaryPrefix") : undefined} />;
}

function ComposerExample(props: Specimen) {
  const expanded = props.state === "expanded";
  const value = signal(expanded ? "Review the attached project notes and explain how the implementation should behave across narrow and wide windows." : "");
  const disabled = props.state === "disabled" || !props.interactive;
  const queue = signal(props.state === "queued");
  const message = "Help me turn these two photos into Studio Ghibli style. Wait, maybe…";
  const tracks = () => size("control.chatComposer.compactTrackHeight");
  return <View style={{ minWidth: 0, gap: space(1), opacity: props.state === "disabled" ? 0.6 : 1 }}>
    <If when={props.state !== "default"}><View style={[row(), { padding: space(2), borderRadius: size("radius.md"), backgroundColor: token("color.composer.contextBackground") }]}>
      <Glyph paths={icons.window} size={14} tone="muted" /><LabText role="body.xs">This computer</LabText>
      <LabText role="body.xs">OpenBitFun</LabText><Glyph paths={branchGlyph} size={14} tone="muted" />
      <LabText role="body.xs">1.0.0-explore · worktree</LabText><StatusPill label="Ask" />
    </View></If>
    <If when={queue()}><View style={[rule(), { padding: space(2), gap: space(1), borderRadius: size("radius.md"), backgroundColor: token("color.surface.raised") }]}>
      <FlowBody strong>Wait for sending · 13</FlowBody>
      <View style={row()}><View style={{ flex: 1, minWidth: 0 }}><FlowBody lines={1}>{message}</FlowBody></View><StatusPill label="3 image attachments" />
        <IconButton paths={send} size={tracks()} label="Send now" disabled={disabled} onPress={() => queue.set(false)} />
        <IconButton paths={deleteGlyph} size={tracks()} label="Delete" disabled={disabled} onPress={() => queue.set(false)} />
        <IconButton paths={icons.file} size={tracks()} label="Edit" disabled={disabled} onPress={() => value.set(message)} />
      </View>
    </View></If>
    <flow.ChatComposer layout={expanded ? "expanded" : "compact"} busy={props.state === "busy"} disabled={disabled}
      startActions={<IconButton label="Add context" paths={plus} size={tracks()} disabled={disabled} onPress={() => {}} />}
      editor={<ComposerInput accessibilityLabel={props.t("flowChat.mock.message")} placeholder="How can I help you..." value={value()} disabled={disabled}
          onChange={event => value.set(event.value)} multiline={expanded} submitBehavior="newline"
          style={{ height: tracks() * (expanded ? 3 : 1), minWidth: 0, color: token("color.content.primary"), fontSize: size("type.flow.control.fontSize") }} />}
      endActions={<View style={row()}><FlowBody tone="muted" lines={1}>deepseek-v4-pro high</FlowBody>
        <IconButton label="Voice input" paths={mic} size={tracks()} disabled={disabled} onPress={() => {}} />
        <Button label="Send" size="xs" variant="primary" loading={props.state === "busy"} disabled={disabled}
          onPress={() => value.set("")} style={{ width: tracks(), paddingHorizontal: 0 }}><Glyph paths={send} size={14} color={token("color.action.primary.content")} /></Button>
      </View>} />
  </View>;
}

function MetricsExample(props: Specimen) {
  const t = presentationTranslate(props.t);
  const unknown = props.state === "unknown";
  const fmt = (value: number) => formatDesignLabNumber(value, props.locale);
  const rows = () => [
    { label: t("modelRound.metrics.total"), value: fmt(24800) },
    { label: t("modelRound.metrics.input"), value: fmt(22400) },
    { label: t("modelRound.metrics.output"), value: fmt(2400) },
    ...(!unknown ? [{ label: t("modelRound.metrics.cache"), value: fmt(62.5) + "%" }] : []),
  ];
  return <flow.FlowChatTurnMetrics label={t("modelRound.metrics.label")} tokenValue={fmt(24800)}
    tokenDescription={t("modelRound.metrics.total")} tokenDetails={<flow.FlowChatMetricDetails rows={rows()} />}
    cacheHitRate={unknown ? null : 62.5}
    rateValue={unknown ? null : t("modelRound.metrics.rateValue", { value: fmt(42) })}
    rateDescription={t("modelRound.metrics.averageRate")} speedLevel={unknown ? null : 3} focusable={props.interactive}
    initialDetail={["focus", "click", "hover"].includes(props.state) ? "tokens" : undefined} />;
}

function ToolReference(props: { nav: LabNavigationProps; locale: Locale }) {
  const t = props.nav.t;
  const groups = flowComponents.flatMap(meta => {
    const entries = mockToolCoverage.filter(item => item.component === meta.name);
    return entries.length ? [{ meta, entries }] : [];
  });
  const replay = signal(0);
  const selected = signal(execScenarios[0]!.id);
  return <View style={{ gap: space(5) }}>
    <LabText role="heading.panel" heading={2}>{t("components.flowChat.toolsTitle")}</LabText>
    <LabText role="body.sm" tone="secondary">{t("components.flowChat.toolsDescription")}</LabText>
    <View style={[rule(), { padding: space(4), borderRadius: size("radius.lg"), gap: space(3) }]}>
      <LabText role="heading.card" heading={3}>{t("flowChat.scenario.title")}</LabText>
      <FlowBody>{t("flowChat.scenario.description")}</FlowBody>
      <View style={row()}><Select compact label={t("flowChat.scenario.select")} value={selected()}
        onChange={selected.set} items={execScenarios.map(({ id }) => ({ value: id, title: id }))} />
        <Button label={t("flowChat.scenario.reset")} size="sm" onPress={() => replay.update(value => value + 1)} />
      </View>
      <Each of={[{ scenario: execScenarios.find(entry => entry.id === selected())!, replay: replay() }]} key={entry => `${entry.scenario.id}:${entry.replay}`}>
        {entry => <ToolReplay t={t} locale={props.locale} scenario={entry().scenario} />}
      </Each>
    </View>
    <Each of={groups} key={entry => entry.meta.name}>{group => <View style={{ gap: space(3) }}>
      <View style={{ ...row(), justifyContent: "space-between" }}>
        <LabText role="heading.card" heading={3}>{group().meta.name}</LabText>
        <Button label={t("components.flowChat.toolCount", { count: group().entries.length })} size="sm" variant="text"
          accessibilityLabel={t("components.flowChat.openComponent", { name: group().meta.name })}
          onPress={() => props.nav.navigate("#component/" + group().meta.name.toLowerCase())} />
      </View>
      <FlowBody tone="secondary">{getComponentDescription(group().meta.name, group().meta.description, t)}</FlowBody>
      <Each of={group().entries} key={entry => entry.tool}>{entry => <View style={[rule(), { padding: space(2), gap: space(2), borderRadius: size("radius.md") }]}>
        <Code>{entry().tool}</Code><ConversationTool t={t} entry={entry()} />
      </View>}</Each>
    </View>}</Each>
    <ConversationToolNotice t={t} />
  </View>;
}

function ToolReplay(props: { t: LabTranslate; locale: Locale; scenario: ExecScenario }) {
  const index = signal(-2);
  const frame = () => props.scenario.steps[Math.max(0, index())]!;
  const finished = () => index() >= 0 && ["completed", "cancelled", "error", "rejected"].includes(frame().item.status);
  const t = props.t;
  return <View testID="tool-replay" style={{ gap: space(3) }}>
    <View style={row()}><Button label={t("flowChat.scenario.next")} size="sm" disabled={index() >= props.scenario.steps.length - 1}
      onPress={() => index.update(value => value + 1)} />
      <FlowBody tone="muted">{index() + 3}/{props.scenario.steps.length + 2} · {frame().at}ms · {t(index() === -2 ? "flowChat.scenario.thinking"
        : index() === -1 ? "flowChat.scenario.exploring" : `flowChat.scenario.phase.${frame().phase}`)}</FlowBody>
    </View>
    <ThinkingRow t={t} active={index() === -2} />
    <If when={index() >= -1}><ExploreRow t={t} locale={props.locale} active={index() === -1} /></If>
    <If when={index() >= 0}><ScenarioCommand t={t} item={frame().item} elapsed={frame().at} /></If>
    <If when={finished()} else={<flow.FlowChatRuntimeStatus label={t("flowChat.scenario.runtime")} visible />}><FlowBody>{t("flowChat.scenario.result")}</FlowBody></If>
  </View>;
}
