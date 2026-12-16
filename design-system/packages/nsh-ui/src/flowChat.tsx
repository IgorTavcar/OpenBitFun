import { cleanup, effect, signal, View, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Button as NativeButton, Collapsible, RadioGroup } from "nsh/base";
import { focusPaint, Glyph, sizeToken, space, TextLabel, token } from "./appearance";
import { Composer, ComposerContextBar } from "./composer";
import { Button, Select } from "./controls";
import { Card, ScrollArea, ShimmerText } from "./content";
import { FlowBody, FlowCard, flowSize } from "./conversation";
import { Empty, ThinkingIndicator, Tooltip } from "./feedback";
import { Checkbox, Input, Radio, SearchField } from "./forms";
import { Disclosure } from "./selection";
import { Spinner } from "./spinner";
import { toolGlyphs } from "./toolCard";

type SurfaceStyle = StyleProp<ViewStyle>;

export function ChatComposer(props: Omit<Parameters<typeof Composer>[0], "compact" | "variant" | "editor"> & {
  editor?: JSX.Element; children?: JSX.Element; layout?: "compact" | "expanded"; busy?: boolean; disabled?: boolean;
}) {
  return <View style={{ width: "100%", minWidth: 0 }} accessibilityState={{ busy: props.busy, disabled: props.disabled }}
    disabled={props.disabled} disabledStyle={{ opacity: 0.55 }}>
    <Composer {...props} editor={props.editor ?? props.children} compact={props.layout === "compact"} variant="chat" />
  </View>;
}

export function ChatComposerContext(props: { leading?: JSX.Element; device?: string; children?: JSX.Element }) {
  return <ComposerContextBar testID="chat-composer-context">
    {props.leading}
    <TextLabel size={sizeToken("type.label.sm.fontSize")} tone="muted"
      style={{ flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>{props.device}</TextLabel>
    {props.children}
  </ComposerContextBar>;
}


function QueueLeadingSlot(props: { children?: JSX.Element }) {
  const slot = () => sizeToken("control.icon.sizeMd");
  return <View style={{ width: slot(), height: slot(), alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
    {props.children}
  </View>;
}

export function ChatComposerQueue(props: { title: string; count?: number | string; children?: JSX.Element; actions?: JSX.Element;
  label?: string; toggleLabel?: string; leading?: JSX.Element; controlHeight?: number; integrated?: boolean;
  open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void; style?: SurfaceStyle }) {
  const local = signal(props.defaultOpen !== false);
  const open = () => props.open ?? local();
  const toggle = () => {
    const next = !open();
    if (props.open === undefined) local.set(next);
    props.onOpenChange?.(next);
  };
  return <View accessibilityLabel={props.label}
    style={[props.integrated
      ? { minWidth: 0, backgroundColor: token("color.surface.tertiary"), paddingHorizontal: space(2), paddingVertical: space(1) }
      : { minWidth: 0, paddingHorizontal: space(1), paddingTop: space(1) }, props.style]}>
    <Collapsible open={open()} content={<View role="list" style={props.integrated ? { minWidth: 0, gap: 2, paddingTop: space(1) } : { minWidth: 0 }}>{props.children}</View>}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(1), minWidth: 0 }}>
        <NativeButton accessibilityLabel={props.toggleLabel ?? props.title} accessibilityState={{ expanded: open() }}
          onPress={toggle} focusVisibleStyle={focusPaint(-1)} hoverStyle={{ backgroundColor: token("color.action.quiet.hover") }}
          style={{ flex: 1, flexDirection: "row", minWidth: 0,
            minHeight: props.controlHeight ?? sizeToken("control.chatComposer.controlHeight"),
            paddingHorizontal: space(2), gap: space(2), alignItems: "center", borderRadius: sizeToken("radius.md") }}>
          <If when={props.leading != null}><QueueLeadingSlot>{props.leading}</QueueLeadingSlot></If>
          <TextLabel size={12} weight="500" tone="secondary"
            style={{ flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>{props.title}</TextLabel>
          <If when={props.count != null}>
            <View style={props.integrated
              ? { paddingHorizontal: space(1) + 2, paddingVertical: 1, borderRadius: 999, backgroundColor: token("color.surface.subtle") }
              : undefined}>
              <TextLabel size={11} weight="500" tone="muted" style={{ fontVariant: ["tabular-nums"], lineHeight: 15 }}>{props.count}</TextLabel>
            </View>
          </If>
          <View style={{ transform: [{ rotate: open() ? "90deg" : "0deg" }] }}>
            <Glyph size={12} paths="chevron-right" tone="muted" />
          </View>
        </NativeButton>
        {props.actions}
      </View>
    </Collapsible>
  </View>;
}

export function ChatComposerQueueItem(props: { label?: string; message?: JSX.Element; leading?: JSX.Element;
  actions?: JSX.Element; status?: JSX.Element; children?: JSX.Element; integrated?: boolean }) {
  return <View style={props.integrated
    ? { flexDirection: "row", alignItems: "center", gap: space(2), minWidth: 0,
      paddingHorizontal: space(2), paddingVertical: space(1), minHeight: sizeToken("control.chatComposer.controlHeight") + 4,
      borderRadius: sizeToken("radius.md"), borderCurve: "continuous" }
    : { flexDirection: "row", alignItems: "center", gap: space(2), minWidth: 0,
      marginHorizontal: space(2), paddingVertical: space(1), minHeight: sizeToken("control.chatComposer.controlHeight"),
      borderTopWidth: sizeToken("border.width.default"), borderColor: token("color.border.subtle") }}
    hoverStyle={{ backgroundColor: token(props.integrated ? "color.action.quiet.hover" : "color.surface.subtle") }}
    focusWithinStyle={{ backgroundColor: token(props.integrated ? "color.action.quiet.hover" : "color.surface.subtle") }}>
    <If when={props.leading != null}><QueueLeadingSlot>{props.leading}</QueueLeadingSlot></If>
    <View style={{ flex: 1, minWidth: 0 }}>{props.message ?? <FlowBody lines={1}>{props.label}</FlowBody>}{props.children}</View>
    {props.status}{props.actions}
  </View>;
}

export function ThinkingBlock(props: { label: string; children?: JSX.Element; expanded?: boolean; defaultExpanded?: boolean;
  streaming?: boolean; visuallyStreaming?: boolean; streamingExpanded?: boolean; onStreamingExpandedChange?: (open: boolean) => void;
  reasoningKind?: "reasoning" | "summary"; status?: string; capsuleLabel?: string; onToggle?: () => void; onOpenDetails?: () => void;
  scrollOwner?: "self" | "parent"; mountContent?: boolean; testID?: string }) {
  const open = signal(Boolean(props.defaultExpanded));
  const visible = () => props.expanded ?? (props.streaming || open());
  const live = () => props.visuallyStreaming ?? props.streaming;
  const toggle = () => {
    if (props.streaming && props.onStreamingExpandedChange) { props.onStreamingExpandedChange(!props.streamingExpanded); return; }
    if (props.expanded === undefined) open.set(!visible());
    props.onToggle?.();
  };
  return <View testID={props.testID} style={{ minWidth: 0 }}>
    <FlowCard label={props.label} summary={props.status} glyph={toolGlyphs[props.reasoningKind === "summary" ? "file" : "layers"]}
      leading={<If when={live()}><ThinkingIndicator /></If>} expanded={visible()} onToggle={toggle}
      trailing={<If when={props.onOpenDetails && props.capsuleLabel}><Button label={props.capsuleLabel!} size="xs" variant="quiet"
        onPress={() => props.onOpenDetails?.()}><Glyph paths={toolGlyphs.window} size={14} tone="secondary" /></Button></If>}>
      <If when={props.mountContent !== false}>
        <If when={props.streaming && !props.streamingExpanded && props.scrollOwner !== "parent"} else={props.children}>
          <ScrollArea edgeFade style={{ maxHeight: flowSize("rowIconSize") * 9 }}><FlowBody>{props.children}</FlowBody></ScrollArea>
        </If>
      </If>
    </FlowCard>
  </View>;
}

export interface FlowGroupFilter { label: string; value: string; options: readonly { value: string; label: string; count?: string }[];
  onValueChange: (value: string) => void }
export interface FlowGroupBrowser { query: string; onQueryChange: (query: string) => void; searchLabel: string; clearSearchLabel: string;
  tools: FlowGroupFilter; status: FlowGroupFilter; resultLabel: string; notice?: string; pending?: boolean; empty: boolean;
  emptyLabel: string; resetLabel: string; onReset: () => void; onInteract?: () => void }
type GroupProps = { children?: JSX.Element; expanded: boolean; onExpandedChange?: (expanded: boolean) => void;
  summary: string; summaryItems?: readonly { label: string; count: string }[]; summaryDescription?: string; itemCount?: number;
  leading?: JSX.Element; placement?: "standalone" | "inline"; streaming?: boolean; bounded?: boolean; externalContent?: boolean;
  browser?: FlowGroupBrowser; testID?: string };

function GroupFilter(props: { filter: FlowGroupFilter; onInteract?: () => void }) {
  return <Select label={props.filter.label} value={props.filter.value}
    items={props.filter.options.map(option => ({ value: option.value, title: option.count == null ? option.label : `${option.label} (${option.count})` }))}
    onChange={next => { props.onInteract?.(); props.filter.onValueChange(next); }} />;
}

export function FlowGroup(props: GroupProps) {
  const contents = <>
    <If when={props.browser}>{filter => <View style={{ minWidth: 0, gap: space(2) }}>
      <SearchField label={filter().searchLabel} clearLabel={filter().clearSearchLabel} value={filter().query}
        onValueChange={query => { filter().onInteract?.(); filter().onQueryChange(query); }} />
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>
        <GroupFilter filter={filter().tools} onInteract={filter().onInteract} /><GroupFilter filter={filter().status} onInteract={filter().onInteract} />
        <FlowBody tone="muted">{filter().resultLabel}</FlowBody><If when={filter().pending}><Spinner size={14} /></If>
      </View>
      <If when={filter().notice}>{notice => <FlowBody tone="muted">{notice()}</FlowBody>}</If>
      <If when={filter().empty}><Empty title={filter().emptyLabel} actions={<Button label={filter().resetLabel} variant="quiet" size="xs" onPress={filter().onReset} />} /></If>
    </View>}</If>
    <If when={!props.externalContent}>{props.children}</If>
  </>;
  return <View testID={props.testID} accessibilityLabel={props.summaryDescription} style={{ minWidth: 0 }}>
    <FlowCard label={props.summary} glyph={toolGlyphs.layers} leading={props.leading} prominent={props.placement === "standalone"}
      expanded={props.expanded} live={props.streaming} onToggle={props.onExpandedChange ? () => props.onExpandedChange?.(!props.expanded) : undefined}
      trailing={<View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flexShrink: 0 }}>
        <Each of={props.summaryItems ?? []} key={item => item.label}>{item => <FlowBody tone="muted">{item().label} {item().count}</FlowBody>}</Each>
        <If when={props.itemCount != null && !props.summaryItems?.length}><FlowBody tone="muted">{props.itemCount}</FlowBody></If>
      </View>}>
      <If when={props.bounded} else={contents}><ScrollArea edgeFade style={{ maxHeight: 360 }} contentStyle={{ gap: flowSize("cardGap") }}>{contents}</ScrollArea></If>
    </FlowCard>
  </View>;
}

export function ExploreGroup(props: GroupProps & { onToggle?: () => void; counts?: { read: number; search: number; command: number } }) {
  return <FlowGroup {...props} itemCount={props.itemCount ?? (props.counts ? props.counts.read + props.counts.search + props.counts.command : undefined)}
    onExpandedChange={props.onExpandedChange ?? props.onToggle} leading={props.leading ?? <Glyph paths={toolGlyphs.search} size={flowSize("rowIconSize")} tone="secondary" />} />;
}

export function ContextLoadGroup(props: GroupProps & { onToggle?: () => void }) {
  return <FlowGroup {...props} onExpandedChange={props.onExpandedChange ?? props.onToggle}
    leading={props.leading ?? <Glyph paths={toolGlyphs.layers} size={flowSize("rowIconSize")} tone="secondary" />} />;
}

export function FlowChatRuntimeStatus(props: { label: string; visible: boolean; placement?: "footer" | "inline"; revealDelayMs?: number }) {
  const shown = signal(false);
  effect(() => {
    shown.set(false);
    if (!props.visible) return;
    const delay = props.revealDelayMs ?? 0;
    if (delay <= 0) { shown.set(true); return; }
    const timer = setTimeout(() => shown.set(true), delay);
    cleanup(() => clearTimeout(timer));
  });
  return <If when={shown()}><View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center",
    marginTop: props.placement === "footer" ? space(2) : 0, gap: flowSize("controlGap") }}>
    <Spinner size={flowSize("rowIconSize")} /><ShimmerText text={props.label} size={sizeToken("type.flow.control.fontSize")} />
  </View></If>;
}

export function FlowChatMetricDetails(props: { rows: readonly { label: string; value: string }[]; note?: string }) {
  return <View style={{ minWidth: 140, gap: space(1) }}>
    <Each of={props.rows} key={row => row.label}>{row => <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space(3) }}>
      <TextLabel tone="secondary" size={12}>{row().label}</TextLabel><TextLabel mono size={12}>{row().value}</TextLabel>
    </View>}</Each>
    <If when={props.note}>{value => <TextLabel size={11} tone="muted">{value()}</TextLabel>}</If>
  </View>;
}

function Metric(props: { value?: string | null; description?: string; details?: JSX.Element; leading?: JSX.Element;
  focusable?: boolean; defaultOpen?: boolean }) {
  const open = signal(Boolean(props.defaultOpen));
  const detail = () => props.details ?? <TextLabel size={12}>{props.description ?? props.value}</TextLabel>;
  const content = () => <>{props.leading}<TextLabel mono tone="muted" size={11}>{props.value}</TextLabel></>;
  return <If when={props.value}>{value => <Tooltip placement="top" interactive open={open()} onOpenChange={open.set} content={detail()}>
    <Button label={props.description ?? value()} size="xs" variant="quiet" onPress={() => {}}
      focusable={props.focusable} tooltip={open() ? undefined : props.description ?? value()}
      style={{ paddingHorizontal: space(1), gap: space(1), minWidth: 0 }}>{content()}</Button>
  </Tooltip>}</If>;
}

export function FlowChatTurnMetrics(props: { label: string; tokenValue?: string | null; tokenDescription?: string; tokenDetails?: JSX.Element;
  cacheHitRate?: number | null; rateValue?: string | null; rateDescription?: string; rateDetails?: JSX.Element;
  ttftValue?: string | null; ttftDescription?: string; ttftDetails?: JSX.Element; speedLevel?: 1 | 2 | 3 | 4 | null; focusable?: boolean;
  initialDetail?: "tokens" | "rate" | "ttft" }) {
  return <View role="group" accessibilityLabel={props.label} style={{ flexDirection: "row", alignItems: "center", gap: space(3), minWidth: 0 }}>
    <Metric value={props.tokenValue} description={props.tokenDescription} details={props.tokenDetails} focusable={props.focusable} defaultOpen={props.initialDetail === "tokens"}
      leading={<If when={props.cacheHitRate != null}>
        <View accessibilityElementsHidden style={{ width: 14, height: 4, borderRadius: 2, backgroundColor: token("color.surface.tertiary"), overflow: "hidden" }}>
          <View style={{ height: 4, width: `${Math.min(1, Math.max(0, (props.cacheHitRate ?? 0) / 100)) * 100}%`, backgroundColor: token("color.accent.default") }} />
        </View>
      </If>} />
    <Metric value={props.rateValue} description={props.rateDescription} details={props.rateDetails} focusable={props.focusable} defaultOpen={props.initialDetail === "rate"}
      leading={<If when={props.speedLevel}><View accessibilityElementsHidden style={{ flexDirection: "row", alignItems: "flex-end", gap: 2 }}>
        <Each of={[1, 2, 3, 4]}>{step => <View style={{ width: 2, height: step() * 2,
          backgroundColor: token(step() <= (props.speedLevel ?? 0) ? "color.content.secondary" : "color.border.subtle") }} />}</Each>
      </View></If>} />
    <Metric value={props.ttftValue} description={props.ttftDescription} details={props.ttftDetails} focusable={props.focusable} defaultOpen={props.initialDetail === "ttft"} />
  </View>;
}

interface AskOption { value: string; label: string; description?: string; disabled?: boolean }
interface AskQuestion { id: string; label?: string; prompt: string; description?: string; options: readonly AskOption[];
  customOption?: AskOption & { inputLabel?: string; placeholder?: string; inputTestID?: string }; selectionMode?: "single" | "multiple" }

export function AskUser(props: { questions: readonly AskQuestion[]; answers?: Readonly<Record<string, readonly string[] | undefined>>;
  customAnswers?: Readonly<Record<string, string | undefined>>; onAnswersChange?: (id: string, values: readonly string[]) => void;
  onCustomAnswerChange?: (id: string, text: string, change: { isComposing: boolean }) => void; onSubmit?: () => void;
  navigation?: { backLabel: string; nextLabel: string; progressLabel: (current: number, total: number) => string; selectionLabel?: (selected: number, total: number) => string };
  state?: "asking" | "submitting" | "submitted" | "completed" | "loading" | "error" | "timeout";
  disabled?: boolean; submitDisabled?: boolean; submitLabel?: string; submittingLabel?: string; statusLabel?: string;
  header?: JSX.Element; headerTrailing?: JSX.Element; summaryLabel?: string; summaryDetail?: string; disclosure?: { label: string; collapseLabel: string };
  expanded?: boolean; defaultExpanded?: boolean; onExpandedChange?: (expanded: boolean) => void;
  waitTiming?: { cancelLabel?: string; cancelDisabled?: boolean; hint?: string; onCancel?: () => void; remainingLabel?: string; settledLabel?: string } }) {
  const open = signal(props.defaultExpanded ?? !props.disclosure);
  const cursor = signal(0);
  const localAnswers = signal<Readonly<Record<string, readonly string[]>>>({});
  const custom = signal<Readonly<Record<string, string>>>({});
  const composing = signal(false);
  const working = () => props.state === "loading" || props.state === "submitting";
  const settled = () => props.state === "submitted" || props.state === "completed" || props.state === "timeout";
  const locked = () => props.disabled || working() || settled();
  const selected = (id: string) => props.answers?.[id] ?? localAnswers()[id] ?? [];
  const answerText = (id: string) => props.customAnswers?.[id] ?? custom()[id] ?? "";
  const index = () => Math.max(0, Math.min(props.questions.length - 1, cursor()));
  const current = () => props.questions[index()];
  const displayed = () => props.navigation && !settled() ? props.questions.slice(index(), index() + 1) : props.questions;
  const change = (question: AskQuestion, option: AskOption, checked: boolean) => {
    if (locked() || option.disabled) return;
    const values = selected(question.id);
    const next = question.selectionMode === "multiple" ? checked ? [...new Set([...values, option.value])] : values.filter(value => value !== option.value)
      : [option.value];
    if (props.answers === undefined) localAnswers.update(previous => ({ ...previous, [question.id]: next }));
    props.onAnswersChange?.(question.id, next);
  };
  const ready = (question: AskQuestion) => selected(question.id).length > 0 && (!question.customOption ||
    !selected(question.id).includes(question.customOption.value) || answerText(question.id).trim() !== "");
  const toggle = () => {
    const next = !(props.expanded ?? open());
    if (props.expanded === undefined) open.set(next);
    props.onExpandedChange?.(next);
  };
  return <Card gap={space(3)}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), minWidth: 0 }}>
      <Glyph paths={toolGlyphs.chat} size={18} tone={props.state === "error" ? "danger" : "secondary"} />
      <View style={{ flex: 1, minWidth: 0 }}>{props.header ?? <FlowBody strong>{props.summaryLabel ?? current()?.label ?? current()?.prompt}</FlowBody>}</View>
      {props.headerTrailing}
      <If when={props.statusLabel}>{status => <FlowBody tone={props.state === "error" ? "danger" : "muted"}>{status()}</FlowBody>}</If>
      <If when={props.disclosure}>{disclosure => <Button label={(props.expanded ?? open()) ? disclosure().collapseLabel : disclosure().label}
        expanded={props.expanded ?? open()} onPress={toggle} size="xs" variant="quiet" />}</If>
    </View>
    <If when={props.expanded ?? open()} else={<If when={props.summaryDetail}>{detail => <FlowBody tone="muted">{detail()}</FlowBody>}</If>}>
      <If when={props.navigation && !settled()}><FlowBody tone="muted">{props.navigation?.progressLabel(index() + 1, props.questions.length)}</FlowBody></If>
      <Each of={displayed()} key={question => question.id}>{question => <View role="group" accessibilityLabel={question().prompt} style={{ gap: space(2), minWidth: 0 }}>
        <FlowBody strong>{question().prompt}</FlowBody>
        <If when={question().description}>{text => <FlowBody tone="secondary">{text()}</FlowBody>}</If>
        <RadioGroup axis="vertical" accessibilityLabel={question().prompt} style={{ gap: space(1) }}>
          <Each of={question().customOption ? [...question().options, question().customOption!] : question().options} key={option => option.value}>
            {option => {
              const checked = () => selected(question().id).includes(option().value);
              const disabled = () => locked() || option().disabled;
              const onCheckedChange = (next: boolean) => change(question(), option(), next);
              const rowStyle = (): ViewStyle => ({
                width: "100%", minHeight: 34, paddingHorizontal: space(2),
                backgroundColor: checked() ? token("color.selection.surface") : "transparent",
              });
              return <If when={question().selectionMode === "multiple"}
                else={<Radio label={option().label} description={option().description} checked={checked()}
                  disabled={disabled()} onCheckedChange={onCheckedChange} style={rowStyle()} />}>
                <Checkbox label={option().label} description={option().description} checked={checked()}
                  disabled={disabled()} onCheckedChange={onCheckedChange} style={rowStyle()} />
              </If>;
            }}
          </Each>
        </RadioGroup>
        <If when={question().customOption && selected(question().id).includes(question().customOption!.value)}>
          <Input label={question().customOption!.inputLabel ?? question().customOption!.label} placeholder={question().customOption!.placeholder}
            testID={question().customOption!.inputTestID} value={answerText(question().id)} disabled={locked()} onComposition={composing.set} onValueChange={text => {
              if (props.customAnswers === undefined) custom.update(previous => ({ ...previous, [question().id]: text }));
              props.onCustomAnswerChange?.(question().id, text, { isComposing: composing() });
            }} />
        </If>
      </View>}</Each>
      <If when={props.waitTiming?.hint || props.waitTiming?.remainingLabel || props.waitTiming?.settledLabel}>
        <FlowBody tone="muted">{settled() ? props.waitTiming?.settledLabel : props.waitTiming?.remainingLabel ?? props.waitTiming?.hint}</FlowBody>
      </If>
      <If when={!settled()}><View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: space(2) }}>
        <If when={props.waitTiming?.onCancel && props.waitTiming?.cancelLabel}><Button label={props.waitTiming!.cancelLabel!} variant="quiet"
          disabled={props.waitTiming?.cancelDisabled} onPress={() => props.waitTiming?.onCancel?.()} /></If>
        <If when={props.navigation && index() > 0}><Button label={props.navigation!.backLabel} variant="quiet" disabled={working()}
          onPress={() => cursor.set(index() - 1)} /></If>
        <If when={props.navigation && index() < props.questions.length - 1} else={<If when={props.submitLabel && props.onSubmit}>
          <Button label={working() ? props.submittingLabel ?? props.submitLabel! : props.submitLabel!} variant="primary" loading={working()}
            disabled={locked() || props.submitDisabled || composing() || !props.questions.every(ready)} onPress={() => props.onSubmit?.()} />
        </If>}>
          <Button label={props.navigation!.nextLabel} variant="primary" disabled={locked() || composing() || !current() || !ready(current()!)}
            onPress={() => cursor.set(index() + 1)} />
        </If>
      </View></If>
    </If>
  </Card>;
}
