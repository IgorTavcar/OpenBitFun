import type { GlyphArtwork } from "./appearance";
import { signal, View, type JSX } from "nsh";
import { Glyph, sizeToken, space, TextLabel, token, type Tone } from "./appearance";
import { Button } from "./controls";
import { StatusPill } from "./selection";
import { FlowBody, FlowCard, flowSize } from "./conversation";
import { ScrollArea } from "./content";

export type FlowChatToolStatus = "pending" | "queued" | "waiting" | "preparing" | "streaming" | "receiving" | "running" |
  "completed" | "error" | "cancelled" | "rejected" | "analyzing" | "pending_confirmation" | "confirmed";

const liveStatuses: ReadonlySet<FlowChatToolStatus> = new Set(["queued", "waiting", "preparing", "streaming", "receiving", "running", "analyzing"]);
export const toolGlyphs = {
  terminal: ["m4 6 6 6-6 6m9-1h7"],
  file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 13h8m-8 4h8"],
  folder: ["M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"],
  search: ["m21 21-4.4-4.4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"],
  check: ["m5 12 4 4L19 6"],
  clock: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 6v6l4 2"],
  link: ["m9 15 6-6m-4-2 2-2a4 4 0 0 1 6 6l-2 2m-4 4-2 2a4 4 0 0 1-6-6l2-2"],
  target: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-5 0a5 5 0 1 1-10 0 5 5 0 0 1 10 0Zm-4 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z"],
  agent: ["M12 4v3M9 4h3m-8 7h16v9H4zm3 4v1m10-1v1M1 14h3m16 0h3"],
  chat: ["M21 4H3v14h5l4 4 4-4h5Z"],
  image: ["M3 4h18v16H3zM8 9h.01m-5 9 5-5 3 3 4-5 6 7"],
  branch: ["M6 6v12m12-12v2a5 5 0 0 1-5 5H6M4 4h4v4H4zm0 12h4v4H4zm12-12h4v4h-4z"],
  layers: ["m12 3 9 5-9 5-9-5Zm-9 9 9 5 9-5m-18 5 9 5 9-5"],
  window: ["M3 4h18v16H3zM3 9h18m-14-2h.01m3 0h.01"],
  book: ["M12 6c-3-2-6-2-10-1v15c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1Zm0 0v15"],
  upload: ["M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4"],
  plug: ["M8 3v5m8-5v5M6 8h12v4a6 6 0 0 1-12 0Zm6 10v4"],
  settings: ["M4 7h16M4 17h16m-11-3v6m6-16v6"],
  info: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 16v-4m0-4h.01"],
} as const;

type PillTone = NonNullable<Parameters<typeof StatusPill>[0]["tone"]>;
type CardKind = "ambient" | "prominent";
export interface ToolAction { key: string; label: string; icon?: GlyphArtwork; disabled?: boolean; intent?: "auxiliary" | "primary"; onPress: () => void }
export interface ToolField { key?: string; label: string; value: JSX.Element; controls?: readonly ToolAction[] }
export interface ToolSection { key: string; label?: string; content: JSX.Element; variant?: "code" | "prose" }
export interface ToolRecord { key: string; title: string; description?: string; state?: string; leading?: JSX.Element;
  fields?: readonly ToolField[]; actions?: readonly ToolAction[]; children?: JSX.Element }

export interface ToolCardProps {
  action: string;
  summary?: string;
  resultSummary?: string;
  status: FlowChatToolStatus;
  statusLabel?: string;
  statusDescription?: string;
  attention?: CardKind;
  outcome?: { label: string; tone: PillTone };
  leading?: JSX.Element;
  glyph?: GlyphArtwork;
  trailing?: JSX.Element;
  footer?: JSX.Element;
  emptyContent?: JSX.Element;
  notice?: JSX.Element;
  error?: JSX.Element;
  actions?: readonly ToolAction[];
  detailsAvailable?: boolean;
  isExpanded?: boolean;
  defaultExpanded?: boolean;
  requiresConfirmation?: boolean;
  previewState?: "hover" | "focus" | "confirmation";
  onToggle?: () => void;
  onExpandedChange?: (expanded: boolean) => void;
  onOpen?: () => void;
  children?: JSX.Element;
}

export function CardActions(props: { actions?: readonly ToolAction[] }) {
  return <If when={Boolean(props.actions?.length)}><View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(1) }}>
    <Each of={props.actions ?? []} key={action => action.key}>{action => <Button label={action().label} onPress={action().onPress}
      variant={action().intent === "primary" ? "primary" : "quiet"} size="xs" disabled={action().disabled}
      leading={<If when={action().icon}>{paths => <Glyph paths={paths()} size={14} />}</If>} />}</Each>
  </View></If>;
}

export function ToolFields(props: { fields?: readonly ToolField[] }) {
  return <Each of={props.fields ?? []} key={field => field.key ?? field.label}>{field => <View style={{ flexDirection: "row", gap: space(2), minWidth: 0 }}>
    <View style={{ maxWidth: sizeToken("control.toolCard.fieldLabelWidth"), minWidth: 76 }}><FlowBody tone="muted">{field().label}</FlowBody></View>
    <View style={{ flex: 1, minWidth: 0 }}><TextLabel size={sizeToken("type.code.output.fontSize")} mono>{field().value}</TextLabel></View>
    <CardActions actions={field().controls} />
  </View>}</Each>;
}

export function ToolCode(props: { label?: string; children?: JSX.Element; tone?: Tone }) {
  return <If when={props.children != null}>
    <View style={{ minWidth: 0, gap: space(1) }}>
      <If when={props.label}>{label => <FlowBody strong>{label()}</FlowBody>}</If>
      <ScrollArea orientation="horizontal" scrollbarVisibility="hover" style={{ flexShrink: 0, maxWidth: "100%" }}
        contentStyle={{ paddingHorizontal: flowSize("codeBlockPaddingInline"), paddingVertical: flowSize("codeBlockPaddingBlock"),
          borderRadius: sizeToken("radius.sm"), backgroundColor: token("color.surface.scene") }}>
        <TextLabel mono size={sizeToken("type.code.output.fontSize")} tone={props.tone}>{props.children}</TextLabel>
      </ScrollArea>
    </View>
  </If>;
}

export function ToolRecords(props: { records?: readonly ToolRecord[]; label?: string; ordered?: boolean; empty?: JSX.Element }) {
  return <View style={{ gap: space(1), minWidth: 0 }}>
    <If when={props.label}>{label => <FlowBody strong>{label()}</FlowBody>}</If>
    <If when={Boolean(props.records?.length)} else={props.empty}>
      <Each of={props.records ?? []} key={record => record.key}>{(record, index) => <View style={{ gap: space(1), minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), minWidth: 0 }}>
          {record().leading}<FlowBody strong lines={1}>{props.ordered ? `${index() + 1}. ` : ""}{record().title}</FlowBody>
          <If when={record().state}>{state => <StatusPill label={state()} />}</If>
          <CardActions actions={record().actions} />
        </View>
        <If when={record().description}>{text => <FlowBody tone="secondary">{text()}</FlowBody>}</If>
        <ToolFields fields={record().fields} />{record().children}
      </View>}</Each>
    </If>
  </View>;
}

export function ToolCard(props: ToolCardProps) {
  const localExpanded = signal(Boolean(props.defaultExpanded));
  const expanded = () => props.isExpanded ?? localExpanded();
  const hasDetails = () => props.detailsAvailable ?? (props.onToggle != null || props.children != null || props.error != null || props.notice != null);
  const failed = () => props.status === "error" || props.status === "rejected";
  const confirmation = () => props.requiresConfirmation || props.status === "pending_confirmation";
  const toggle = () => {
    if (!hasDetails()) { props.onOpen?.(); return; }
    const next = !expanded();
    if (props.isExpanded === undefined) localExpanded.set(next);
    props.onExpandedChange?.(next);
    props.onToggle?.();
  };
  return <FlowCard glyph={props.glyph ?? toolGlyphs.terminal} leading={props.leading} label={props.action}
    summary={props.resultSummary ?? props.summary} prominent={props.attention === "prominent"} expanded={expanded()}
    onToggle={hasDetails() || props.onOpen ? toggle : undefined} live={liveStatuses.has(props.status)}
    previewState={props.previewState ?? (confirmation() ? "confirmation" : undefined)}
    tone={failed() ? "danger" : confirmation() ? "warning" : undefined} statusLabel={props.statusLabel ?? props.statusDescription}
    trailing={<View style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 0 }}>
      <If when={props.outcome}>{outcome => <StatusPill label={outcome().label} tone={outcome().tone} />}</If>
      {props.trailing}<CardActions actions={props.actions} />
    </View>}>
    {props.children}
    <If when={props.notice != null}><FlowBody tone="muted">{props.notice}</FlowBody></If>
    <If when={props.error != null}><FlowBody tone="danger">{props.error}</FlowBody></If>
    {props.footer}
  </FlowCard>;
}

export function AmbientToolCard(props: ToolCardProps) { return <ToolCard {...props} attention="ambient" />; }
export function ProminentToolCard(props: ToolCardProps) { return <ToolCard {...props} attention="prominent" />; }

export function ToolRelationRow(props: { label: string; summary?: string; leading?: JSX.Element; trailing?: JSX.Element;
  tone?: Tone; onOpen?: () => void }) {
  return <FlowCard glyph={toolGlyphs.branch} leading={props.leading} label={props.label} summary={props.summary} trailing={props.trailing}
    tone={props.tone} onToggle={props.onOpen} />;
}

export interface SemanticToolCardProps extends ToolCardProps {
  fields?: readonly ToolField[];
  sections?: readonly ToolSection[];
  records?: readonly ToolRecord[];
  recordsLabel?: string;
  ordered?: boolean;
  media?: JSX.Element;
  connection?: { from: string; to: string };
  paramsText?: string;
  paramsLabel?: string;
  resultText?: string;
  resultLabel?: string;
  onDetailsChange?: () => void;
}

function SemanticToolCard(props: SemanticToolCardProps) {
  const details = () => props.detailsAvailable ?? Boolean(props.fields?.length || props.sections?.length || props.records || props.media ||
    props.connection || props.paramsText || props.resultText || props.children || props.error || props.notice);
  return <ToolCard {...props} detailsAvailable={details()} onExpandedChange={open => {
    props.onExpandedChange?.(open);
    props.onDetailsChange?.();
  }}>
    <If when={props.connection}>{connection => <FlowBody>{connection().from} → {connection().to}</FlowBody>}</If>
    <ToolFields fields={props.fields} />
    <Each of={props.sections ?? []} key={section => section.key}>{section => <If when={section().variant === "code"} else={
      <View style={{ gap: space(1) }}><If when={section().label}><FlowBody strong>{section().label}</FlowBody></If><FlowBody>{section().content}</FlowBody></View>
    }><ToolCode label={section().label}>{section().content}</ToolCode></If>}</Each>
    <If when={props.records != null || props.recordsLabel != null || props.emptyContent != null}>
      <ToolRecords records={props.records} label={props.recordsLabel} ordered={props.ordered} empty={props.emptyContent} />
    </If>
    {props.media}
    <If when={props.paramsText}><ToolCode label={props.paramsLabel}>{props.paramsText}</ToolCode></If>
    <If when={props.resultText}><ToolCode label={props.resultLabel}>{props.resultText}</ToolCode></If>
    {props.children}
  </ToolCard>;
}

function semantic(glyph: keyof typeof toolGlyphs, attention: CardKind = "ambient") {
  return (props: SemanticToolCardProps) => <SemanticToolCard {...props} glyph={props.glyph ?? toolGlyphs[glyph]} attention={props.attention ?? attention} />;
}

export const GoalToolCard = semantic("target", "prominent");
export const AgentRosterToolCard = semantic("agent");
export const SessionHistoryToolCard = semantic("chat");
export const ImageAnalysisToolCard = semantic("image", "prominent");
export const TimeToolCard = semantic("clock");
export function McpResourceToolCard(props: SemanticToolCardProps & { kind?: "resources" | "prompts" }) {
  return <SemanticToolCard {...props} glyph={props.glyph ?? toolGlyphs[props.kind === "prompts" ? "chat" : "plug"]} />;
}
export const WorktreeToolCard = semantic("branch", "prominent");
export const PortForwardToolCard = semantic("link", "prominent");
export const ReviewPlatformToolCard = semantic("check", "prominent");
export const FrontendWorkbenchToolCard = semantic("window", "prominent");
export const MiniAppFinalizeToolCard = semantic("window", "prominent");
export const MarketplacePublishToolCard = semantic("upload", "prominent");
export const PlaybookToolCard = semantic("book");
export const DesktopCardToolCard = semantic("window");
