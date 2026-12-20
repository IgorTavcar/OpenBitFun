import { cleanup, computed, effect, host, Scroll, signal, View, windowSize, type JSX, type ScrollRef } from "nsh";
import { ComposerInput } from "@openbitfun/nsh-ui";
import { Button, ComposerSurface, Glyph, IconButton, MenuSurface, Spinner, StatusPill, TabGroup, TextLabel, token } from "@openbitfun/nsh-ui";
import { ConversationTitle, ConversationToolbar, flowMessageWidthLimit, MessageActionRow,
  TurnNotice, UserMessageSurface } from "@openbitfun/nsh-ui/conversation";
import type { LabTranslate, NativeLabState } from "../src/nativeLabContract";
import { flowChatMockScenarios, type FlowChatMockScenario } from "../src/preview/flowChatMockScenarios";
import { mockToolCoverage, type MockToolScope } from "../src/preview/flowChatMockToolsData";
import { icons, LabText, size, space } from "./chrome";
import { branchGlyph, ExploreRow, FilePreview, FlowBody, flowSize, ScenarioCommand, ScopeQuestion, ThinkingRow, TodoRow, type ScopeAnswer } from "./ConversationCards";
import { checkGlyph, Code, copyGlyph, replayGlyph, rule } from "./SpecimenTools";
import { ConversationToolFilter, ConversationToolGallery, ConversationToolNotice } from "./ConversationTools";

const upload = ["M12 20V4m-6 6 6-6 6 6"];
const deleteGlyph = ["M4 7h16m-10-3h4m-8 3 1 13h10l1-13M10 11v5m4-5v5"];
const maximize = ["M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5"];
const minimize = ["M9 4v5H4m11-5v5h5M9 20v-5H4m11 5v-5h5"];
const terminalStatuses = ["completed", "error", "cancelled", "rejected"];
const file = "src/pages/LoginPage.tsx";
const testFile = "src/pages/LoginPage.test.tsx";
const loginDiff = '- const name = session.user.name;\n+ const name = session?.user?.name ?? "";\n+ if (!session) return <SignInForm />;';
const testDiff = "+ it('renders safely without a session', () => {\n+   render(<LoginPage session={null} />);\n+   expect(screen.getByRole('button')).toBeVisible();\n+ });";
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, gap: space(2), minWidth: 0 });

export function Conversation(props: {
  t: LabTranslate; locale: NativeLabState["locale"]; fullscreen: boolean; onFullscreen: (value: boolean) => void;
}) {
  const selected = signal<FlowChatMockScenario["id"] | "all-tools">("completed");
  const scope = signal<MockToolScope>("all");
  const replay = signal(0);
  const t = props.t;
  const scenario = () => flowChatMockScenarios.find(entry => entry.id === (selected() === "all-tools" ? "completed" : selected()))!;
  return <View style={{ flex: props.fullscreen ? 1 : undefined, minHeight: 0, gap: space(props.fullscreen ? 2 : 5) }}>
    <View style={{ ...row(), flexWrap: "wrap", justifyContent: "space-between", flexShrink: 0,
      columnGap: space(3), rowGap: space(3), paddingBottom: props.fullscreen ? 0 : space(4) }}>
      <LabText role={props.fullscreen ? "heading.card" : "heading.page"} heading={1}>{t("design.conversation")}</LabText>
      <View style={row()}>
        <Button label={t("flowChat.scenario.reset")} size="sm" leading={<Glyph paths={replayGlyph} size={14} />}
          onPress={() => replay.update(value => value + 1)} />
        <Button label={t(props.fullscreen ? "flowChat.mock.exitFullscreen" : "flowChat.mock.enterFullscreen")} size="sm" selected={props.fullscreen}
          leading={<Glyph paths={props.fullscreen ? minimize : maximize} size={14} />} onPress={() => props.onFullscreen(!props.fullscreen)} />
      </View>
    </View>
    <Scroll horizontal scrollbar={false} style={{ height: size("control.tabGroup.itemHeight"), minWidth: 0, flexShrink: 0 }}
      contentStyle={{ alignItems: "center" }}>
      <TabGroup label={t("flowChat.mock.scenarios")} variant="surface" value={selected()}
        items={[{ value: "all-tools", label: t("flowChat.mock.allTools", { count: mockToolCoverage.length }) },
          ...flowChatMockScenarios.map(({ id }) => ({ value: id, label: t(`flowChat.mock.variant.${id}`) }))]}
        onChange={next => { selected.set(next); replay.set(0); }} />
    </Scroll>
    <If when={selected() === "all-tools"}><ConversationToolFilter t={t} scope={scope()} onChange={scope.set} /></If>
    <Each of={[{ scenario: scenario(), replay: replay(), selected: selected() }]} key={entry => `${entry.selected}-${entry.replay}`}>
      {entry => <Scenario t={t} locale={props.locale} fullscreen={props.fullscreen} scenario={entry().scenario} fromStart={entry().replay > 0}
        gallery={entry().selected === "all-tools" ? <ConversationToolGallery t={t} scope={scope()} /> : undefined} />}
    </Each>
    <If when={!props.fullscreen}><LabText role="body.xs" tone="muted">{t("flowChat.mock.localOnly")}</LabText></If>
    <If when={!props.fullscreen && selected() === "all-tools"}><ConversationToolNotice t={t} /></If>
  </View>;
}

function MessageCopy(props: { t: LabTranslate; text: string }) {
  const state = signal<"idle" | "copied" | "error">("idle");
  let mounted = true;
  cleanup(() => { mounted = false; });
  const finish = (value: "copied" | "error") => { if (mounted) state.set(value); };
  return <MessageActionRow live style={{ alignSelf: "flex-end" }}>
    <IconButton paths={state() === "copied" ? checkGlyph : copyGlyph} size={flowSize("metadataActionSize")}
      label={props.t(state() === "copied" ? "flowChat.scenario.copied" : "flowChat.scenario.copy")}
      onPress={() => { void host.call("lab.copy", { text: props.text }).then(() => finish("copied"), () => finish("error")); }} />
    <If when={state() === "error"}><FlowBody tone="danger">{props.t("flowChat.scenario.copyFailed")}</FlowBody></If>
  </MessageActionRow>;
}

function UserTurn(props: { t: LabTranslate; message: string; newTurn?: boolean }) {
  return <View role="group" accessibilityLabel={props.t("flowChat.mock.user")}
    style={{ gap: space(1) / 2, alignItems: "flex-end", alignSelf: "flex-end", maxWidth: flowMessageWidthLimit(),
      paddingTop: props.newTurn ? flowSize("turnGap") + space(4) : flowSize("userMessageMarginBlockStart") }}>
    <UserMessageSurface>
      <TextLabel size={size("type.flow.body.fontSize")} lineHeight={size("type.flow.body.fontSize") * size("type.flow.body.lineHeight")}>
        {props.message}
      </TextLabel>
    </UserMessageSurface>
    <MessageCopy t={props.t} text={props.message} />
  </View>;
}

interface LocalMessage { id: number; text: string }

function Scenario(props: {
  t: LabTranslate; locale: NativeLabState["locale"]; fullscreen: boolean; scenario: FlowChatMockScenario; fromStart: boolean; gallery?: JSX.Element;
}) {
  const t = props.t;
  const { steps } = props.scenario;
  const index = signal(props.fromStart ? 0 : props.scenario.initialStep);
  const stopped = signal(false);
  const answered = signal(false);
  const answer = signal<ScopeAnswer>("");
  const queued = signal<LocalMessage[]>([]);
  const sent = signal<LocalMessage[]>([]);
  let nextId = 0;
  let transcript: ScrollRef | undefined;
  const active = () => steps[index()]!;
  const step = computed(() => {
    const shot = active();
    const command = shot.command && stopped() && !terminalStatuses.includes(shot.command.status)
      ? { ...shot.command, status: "cancelled" as const, isParamsStreaming: false } : shot.command;
    const analysis = answered() && answer() === "inspect";
    const finished = stopped() || analysis || shot.phase === "result";
    const waiting = !finished && shot.phase === "question";
    const cancelled = stopped() || command?.status === "cancelled";
    const success = finished && !stopped() && !analysis && command?.status === "completed";
    const outcome = analysis ? "analysis" : cancelled ? "cancelled" : command?.status === "error" ? "error" : "completed";
    const status = waiting ? "question" : !finished ? "running" : cancelled ? "cancelled" : command?.status === "error" ? "error" : "completed";
    return { ...shot, command, analysis, finished, waiting, cancelled, success, outcome, status, busy: !finished && !waiting } as const;
  });
  const questionAt = steps.findIndex(entry => entry.phase === "question");
  const showChanges = () => index() >= steps.findIndex(entry => entry.phase === "editing") && !step().analysis;
  const result = () => t(`flowChat.mock.result.${step().outcome}`);
  const detail = () => t(stopped() && !showChanges() ? "flowChat.mock.resultDetail.stoppedBeforeChanges" : `flowChat.mock.resultDetail.${step().outcome}`);
  const statusTone = () => step().status === "error" ? "danger" : step().waiting ? "warning" : "neutral";
  const assistant = () => ({ gap: flowSize("flowItemGap"), minWidth: 0 });
  const reading = () => flowSize("transcriptMaxWidth");
  const rail = () => flowSize("turnRailOffset") + flowSize("turnRailWidth");
  const width = signal(0);

  effect(() => {
    if (!sent().length) return;
    const timer = setTimeout(() => transcript?.scrollToEnd({ animated: false }), 0);
    cleanup(() => clearTimeout(timer));
  });
  function send(text: string) {
    const message = { id: ++nextId, text };
    if (step().finished) sent.update(items => [...items, message]);
    else queued.update(items => [...items, message]);
  }
  function remove(id: number) { queued.update(items => items.filter(item => id !== item.id)); }

  return <View role="tabpanel" accessibilityLabel={t(`flowChat.mock.variant.${props.scenario.id}`)}
    style={{ flex: props.fullscreen ? 1 : undefined, minHeight: 0, minWidth: 0 }}>
    <ConversationToolbar style={{ gap: space(3), flexWrap: "wrap", paddingTop: space(2), paddingBottom: space(4), flexShrink: 0 }}
      actions={<>
        <StatusPill label={t(`flowChat.mock.variant.${step().status}`)} tone={statusTone()} live />
        <Button label={t("flowChat.scenario.next")} variant="text" size="sm" disabled={step().finished || step().waiting}
          onPress={() => index.update(value => Math.min(value + 1, steps.length - 1))} />
      </>}>
      <View style={{ gap: space(1), flexGrow: 1, minWidth: windowSize().width <= 720 ? "100%" : 0 }}>
        <ConversationTitle>{t("flowChat.mock.sessionTitle")}</ConversationTitle><LabText role="body.xs" tone="muted">/workspace/project</LabText>
      </View>
    </ConversationToolbar>
    <View style={[rule(), { minHeight: 0, flex: props.fullscreen ? 1 : undefined, height: props.fullscreen ? undefined : windowSize().height * 0.75,
      backgroundColor: token("color.surface.scene"), borderRadius: size("radius.lg"), overflow: "hidden" }]}
      onLayout={event => width.set(event.bounds.size.width)}>
      <Scroll ref={ref => { transcript = ref ?? undefined; }} role="region" accessibilityLabel={t("flowChat.mock.transcript")}
        scrollbar style={{ flex: 1, minHeight: 0 }} contentStyle={{ alignItems: "stretch", paddingTop: space(4), paddingBottom: space(6) }}>
        <View style={{ alignSelf: "flex-start", width: Math.max(0, Math.min(reading(), width() - rail() - space(2) - 2 * space(1))),
          marginLeft: Math.max(rail() + space(1), (width() - reading()) / 2),
          paddingHorizontal: flowSize(windowSize().width <= 768 ? "contentPaddingInlineMobile" : "contentPaddingInline"), gap: flowSize("flowItemGap") }}>
          <UserTurn t={t} message={t("flowChat.mock.request")} />
          <View role="group" accessibilityLabel="OpenBitFun" style={assistant()}>
            <FlowBody>{t("flowChat.mock.intro")}</FlowBody>
            <ThinkingRow t={t} active={!step().finished && step().phase === "thinking"} />
            <If when={index() >= 1}><ExploreRow t={t} locale={props.locale} active={!step().finished && step().phase === "exploring"} /></If>
            <If when={index() >= 2}><FlowBody>{t("flowChat.mock.finding")}</FlowBody></If>
            <If when={questionAt >= 0 && index() >= questionAt}><ScopeQuestion t={t} answer={answer()} submitted={answered()} onChange={answer.set}
              onSubmit={() => { answered.set(true); if (answer() !== "inspect") index.update(value => value + 1); }} /></If>
          </View>
          <If when={showChanges()}>
            <UserTurn t={t} message={t("flowChat.mock.steering")} />
            <View role="group" accessibilityLabel="OpenBitFun" style={assistant()}>
              <FlowBody>{t("flowChat.mock.applied")}</FlowBody>
              <ThinkingRow t={t} summary />
              <TodoRow t={t} finished={step().success} active={step().busy} cancelled={step().cancelled} />
              <FilePreview t={t} path={file} label={t("flowChat.mock.edit")} additions={2} deletions={1} diff={loginDiff} />
              <FilePreview t={t} path={testFile} label={t("flowChat.mock.edit")} additions={8} deletions={0} diff={testDiff} />
              <If when={step().command}>{command => <ScenarioCommand t={t} item={command()} elapsed={step().at} />}</If>
            </View>
          </If>
          <If when={step().finished}><View role="group" accessibilityLabel="OpenBitFun" style={assistant()}>
            <If when={step().outcome === "error" || step().cancelled} else={<>
              <FlowBody strong>{result()}</FlowBody><FlowBody>{detail()}</FlowBody>
              <If when={step().success}><FlowBody>• {file} — {t("flowChat.mock.fileResult")}</FlowBody>
                <FlowBody>• {testFile} — {t("flowChat.mock.testResult")}</FlowBody></If>
              <MessageCopy t={t} text={`${result()}\n${detail()}`} />
            </>}>
              <TurnNotice title={result()} tone={step().cancelled ? "muted" : "danger"}
                trailing={<MessageCopy t={t} text={`${result()}\n${detail()}`} />}>
                <FlowBody>{detail()}</FlowBody>
              </TurnNotice>
            </If>
          </View></If>
          <If when={step().success && props.gallery != null}>
            <UserTurn t={t} message={t("flowChat.mock.toolsRequest")} newTurn />
            {props.gallery}
          </If>
          <Each of={sent()} key={item => item.id}>{message => <>
            <UserTurn t={t} message={message().text} newTurn />
            <View role="group" accessibilityLabel="OpenBitFun"><FlowBody>{t("flowChat.mock.localReply")}</FlowBody></View>
          </>}</Each>
          <If when={step().busy}><View accessibilityLiveRegion="polite" style={row()}>
            <Spinner size={flowSize("rowIconSize")} /><FlowBody tone="muted">{t(`flowChat.mock.runtime.${step().phase}`)}</FlowBody>
          </View></If>
        </View>
      </Scroll>
      <PreviewComposer t={t} finished={step().finished} busy={step().busy} queued={queued()} send={send} stop={() => stopped.set(true)}
        remove={remove} sendQueued={message => { sent.update(items => [...items, message]); remove(message.id); }} />
    </View>
  </View>;
}

function PreviewComposer(props: { t: LabTranslate; finished: boolean; busy: boolean; queued: LocalMessage[];
  send: (text: string) => void; stop: () => void; remove: (id: number) => void; sendQueued: (message: LocalMessage) => void }) {
  const t = props.t;
  const draft = signal("");
  const composing = signal(false);
  const model = signal("deepseek-v4-pro");
  const modelOpen = signal(false);
  const multiline = () => draft().includes("\n");
  const track = () => size("control.chatComposer.compactTrackHeight");
  const action = () => t(props.finished ? "flowChat.mock.send" : "flowChat.mock.enqueue");
  const press = () => { const text = draft().trim(); if (text) { props.send(text); draft.set(""); } };
  const items = () => ["deepseek-v4-pro", "gpt-5.6"].map(name => ({
    id: name, label: name, checked: name === model(), radio: true, onSelect: () => model.set(name),
  }));

  return <View style={{ alignSelf: "center", width: "100%", maxWidth: flowSize("transcriptMaxWidth"), paddingHorizontal: space(2),
    paddingBottom: space(6), flexShrink: 0, gap: space(1) }}>
    <View style={[row(), { paddingHorizontal: space(2), paddingVertical: space(1) + space(1) / 4 }]}>
      <Glyph paths={branchGlyph} size={size("control.icon.sizeXs")} tone="muted" /><LabText role="body.xs" tone="muted">main</LabText>
      <View style={{ flex: 1 }} /><LabText role="body.xs" tone="muted">project</LabText>
    </View>
    <If when={props.queued.length > 0}><Scroll scrollbar style={[rule(), { maxHeight: windowSize().height * 0.18,
      backgroundColor: token("color.surface.raised"), borderRadius: size("radius.md") }]}
      contentStyle={{ gap: space(1), padding: space(2) }} role="region" accessibilityLabel={t("flowChat.mock.queued")}>
      <FlowBody strong>{t("flowChat.mock.queued")} · {props.queued.length}</FlowBody>
      <Each of={props.queued} key={message => message.id}>{message => <View style={row()}>
        <View style={{ flex: 1, minWidth: 0 }}><FlowBody lines={2}>{message().text}</FlowBody></View>
        <IconButton label={t("flowChat.mock.sendQueued")} paths={upload} size={track()} disabled={!props.finished} onPress={() => props.sendQueued(message())} />
        <IconButton label={t("flowChat.mock.deleteQueued")} paths={deleteGlyph} size={track()} onPress={() => props.remove(message().id)} />
      </View>}</Each>
    </Scroll></If>
    <ComposerSurface compact={!multiline()} variant="chat" testID="conversation-composer"
      editor={<View style={{ paddingHorizontal: space(3), minWidth: 0 }}><ComposerInput testID="conversation-preview-input"
        value={draft()} multiline submitBehavior="submit" returnKeyType="send"
        accessibilityLabel={t("flowChat.mock.message")} placeholder={t("flowChat.mock.placeholder")}
        onCompositionChange={event => composing.set(event.composing)} onChange={event => draft.set(event.value)} onSubmit={() => { if (!composing()) press(); }}
        style={{ minWidth: 0, height: multiline() ? track() * 3 : track(), fontFamily: token("type.body.sm.fontFamily"),
          fontSize: size("type.flow.control.fontSize"), lineHeight: track(), color: token("color.content.primary"), backgroundColor: "transparent" }} /></View>}
      endActions={<View style={row()}>
        <MenuSurface label={t("flowChat.mock.model")} placement="top" items={items()} open={modelOpen()} onOpenChange={modelOpen.set}
          trigger={<Button label={t("flowChat.mock.model")} onPress={() => {}} size="xs" variant="quiet" expanded={modelOpen()}
            style={{ minHeight: track(), paddingHorizontal: space(2), opacity: size("control.flowChat.modelIdleOpacity") }}>
            <FlowBody lines={1} tone="secondary">{model()}</FlowBody><LabText role="body.xs" tone="muted">high</LabText>
          </Button>} />
        <If when={props.busy}><IconButton label={t("flowChat.mock.stop")} paths={icons.stop} size={track()} onPress={props.stop} /></If>
        <Button label={action()} variant="primary" size="xs" disabled={!draft().trim()} onPress={press}
          style={{ width: track(), height: track(), minHeight: track(), paddingHorizontal: 0 }}>
          <Glyph paths={upload} size={size("control.chatComposer.actionIconSize")} color={token("color.action.primary.content")} />
        </Button>
      </View>} />
  </View>;
}
