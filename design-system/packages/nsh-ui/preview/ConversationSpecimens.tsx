import { signal, View } from "nsh";
import * as ui from "../src/index";
import { space } from "../src/appearance";
import type { SpecimenLabels, SpecimenRenderer } from "./SpecimenLabels";

function ConversationParts(props: { labels: SpecimenLabels }) {
  const showing = signal(true);
  return <ui.Stack gap={space(3)} style={{ width: "100%", maxWidth: 440 }}>
    <ui.ConversationToolbar actions={<ui.IconButton label={props.labels.menu} name="more" variant="quiet"
      onPress={() => showing.update(value => !value)} />}>
      <ui.ConversationTitle>{props.labels.session}</ui.ConversationTitle>
    </ui.ConversationToolbar>
    <ui.UserMessageSurface><ui.FlowBody>{props.labels.appearance}</ui.FlowBody></ui.UserMessageSurface>
    <ui.MessageActionRow label={props.labels.session} visible={showing()} style={{ alignSelf: "flex-end" }}>
      <ui.IconButton label={props.labels.settings} name="settings" size="xs" variant="quiet"
        onPress={() => showing.set(false)} />
    </ui.MessageActionRow>
    <ui.FlowBody tone="secondary">{props.labels.description}</ui.FlowBody>
  </ui.Stack>;
}

function ComposerParts(props: { labels: SpecimenLabels }) {
  const input = signal("");
  const queued = signal(props.labels.description);
  const compact = signal(false);
  const submit = () => {
    const draft = input().trim();
    if (draft) {
      queued.set(draft);
      input.set("");
    }
  };
  return <ui.Stack gap={space(2)} style={{ width: "100%", maxWidth: 460 }}>
    <ui.ChatComposerQueue title={props.labels.notifications} count={queued() ? 1 : 0}>
      <If when={queued()}>{message => <ui.ChatComposerQueueItem label={message()}
        leading={<ui.Icon name="bell" size={14} />}
        actions={<ui.IconButton name="xmark" label={props.labels.remove} size="xs" variant="quiet" onPress={() => queued.set("")} />}
      />}</If>
    </ui.ChatComposerQueue>
    <ui.Card appearance="subtle" padding={0} gap={0}>
      <ui.ChatComposerContext device={props.labels.local} leading={<ui.Icon name="laptop" size={14} />} />
      <ui.ComposerSurface compact={compact()} editor={<ui.ComposerInput accessibilityLabel={props.labels.session} value={input()} onChange={event => input.set(event.value)}
        onSubmit={submit} placeholder={props.labels.session} />}
        endActions={<ui.ComposerToolbar label={props.labels.settings}>
          <ui.Button label={props.labels.appearance} size="sm" variant="quiet" onPress={() => compact.update(value => !value)} />
          <ui.ComposerDivider />
          <ui.IconButton label={props.labels.submit} name="arrow-up" shape="circle" variant="primary" onPress={submit} />
        </ui.ComposerToolbar>} />
    </ui.Card>
  </ui.Stack>;
}

function ComposerContextSample(props: { labels: SpecimenLabels }) {
  return <ui.ComposerContextBar label={props.labels.local}>
    <ui.Icon name="laptop" size={16} /><ui.TextLabel>{props.labels.local}</ui.TextLabel>
    <ui.StatusPill label={props.labels.session} />
  </ui.ComposerContextBar>;
}

function ToolParts(props: { labels: SpecimenLabels }) {
  const detail = signal(true);
  return <ui.Stack gap={space(2)} style={{ width: "100%", maxWidth: 460 }}>
    <ui.ToolCard action="git status" summary="README.md" status="completed" attention="prominent" defaultExpanded>
      <ui.ToolFields fields={[{ key: "file", label: props.labels.project, value: "README.md" }]} />
      <ui.ToolCode label={props.labels.local}>git status --short</ui.ToolCode>
      <ui.ToolRecords records={[{ key: "readme", title: "README.md", description: props.labels.description }]} />
      <ui.CardActions actions={[{ key: "details", label: props.labels.settings, icon: "settings", onPress: () => detail.update(value => !value) }]} />
    </ui.ToolCard>
    <ui.ToolCardSurface appearance="prominent">
      <ui.FlowDisclosureRow label={props.labels.settings} expanded={detail()} onPress={() => detail.update(value => !value)}>
        <ui.FlowRowIconSlot><ui.Icon name={detail() ? "chevron-down" : "chevron-right"} size={14} /></ui.FlowRowIconSlot>
        <ui.FlowBody>{props.labels.settings}</ui.FlowBody>
      </ui.FlowDisclosureRow>
      <If when={detail()}>
        <ui.ToolCardDetails><ui.FlowBody tone="secondary">{props.labels.description}</ui.FlowBody></ui.ToolCardDetails>
      </If>
    </ui.ToolCardSurface>
  </ui.Stack>;
}

function FlowCardSample(props: { labels: SpecimenLabels }) {
  const expanded = signal(true);
  return <View style={{ width: "100%", maxWidth: 420 }}>
    <ui.FlowCard label={props.labels.settings} summary="README.md" glyph="file-code" prominent
      expanded={expanded()} onToggle={() => expanded.update(value => !value)}>
      <ui.FlowBody tone="secondary">{props.labels.description}</ui.FlowBody>
    </ui.FlowCard>
  </View>;
}

function VoiceParts(props: { labels: SpecimenLabels }) {
  const muted = signal(false);
  const active = signal(true);
  const settings = signal(false);
  const close = () => active.set(false);
  return <View style={{ width: "100%", maxWidth: 410, alignItems: "flex-start" }}>
    <If when={active()} else={<ui.Button label={props.labels.open} onPress={() => active.set(true)} />}>
      <ui.VoiceCallPanel title={props.labels.assistant}
        labels={{ back: props.labels.back, close: props.labels.close, settings: props.labels.settings, mute: props.labels.mute, unmute: props.labels.unmute, end: props.labels.endCall }}
        muted={muted()} onToggleMute={() => muted.update(value => !value)} onBack={close} onClose={close}
        onOpenSettings={() => settings.update(value => !value)} onEnd={close}
        userTranscript={props.labels.appearance} assistantTranscript={props.labels.description}
        status={settings() ? props.labels.settings : undefined} style={{ height: 360, width: "100%" }} />
    </If>
  </View>;
}

const conversation: SpecimenRenderer = labels => <ConversationParts labels={labels} />;
const composer: SpecimenRenderer = labels => <ComposerParts labels={labels} />;
const tools: SpecimenRenderer = labels => <ToolParts labels={labels} />;
const voice: SpecimenRenderer = labels => <VoiceParts labels={labels} />;

export const conversationSpecimens = {
  ConversationTitle: conversation,
  ConversationToolbar: conversation,
  MessageActionRow: conversation,
  UserMessageSurface: conversation,
  FlowBody: conversation,
  ChatComposerContext: composer,
  ChatComposerQueue: composer,
  ChatComposerQueueItem: composer,
  ComposerInput: composer,
  ComposerToolbar: composer,
  ComposerDivider: composer,
  ComposerSurface: composer,
  ComposerContextBar: labels => <ComposerContextSample labels={labels} />,
  FlowChatMetricDetails: labels => <ui.FlowChatMetricDetails
    rows={[{ label: "TTFT", value: "450 ms" }, { label: "Tokens", value: "1,280" }]} note={labels.session} />,
  CardActions: tools,
  ToolFields: tools,
  ToolCode: tools,
  ToolRecords: tools,
  ToolCard: tools,
  ToolCardSurface: tools,
  ToolCardDetails: tools,
  FlowDisclosureRow: tools,
  FlowRowIconSlot: tools,
  FlowCard: labels => <FlowCardSample labels={labels} />,
  VoiceCallHeader: voice,
  VoiceCallIdentity: voice,
  VoiceCallTranscript: voice,
  VoiceCallControls: voice,
} satisfies Record<string, SpecimenRenderer>;
