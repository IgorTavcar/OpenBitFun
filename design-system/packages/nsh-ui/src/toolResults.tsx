import { effect, Image, signal, View, windowSize, type ImageProps, type JSX } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
import { Glyph, sizeToken, space, TextLabel, token, useAppearance } from "./appearance";
import { FlowBody, flowSize } from "./conversation";
import { Button, Link } from "./controls";
import { Dialog } from "./feedback";
import { ToolCard, ToolCode, ToolFields, ToolRecords, toolGlyphs,
  type ToolAction, type ToolCardProps, type ToolField, type ToolRecord } from "./toolCard";

type CardState = Omit<ToolCardProps, "action" | "summary" | "children">;
type TextCardState = Omit<ToolCardProps, "children">;

function CommandOutput(props: { text: string; label?: string; fixed?: boolean }) {
  const ref = signal<TerminalRef>();
  const ready = signal(false);
  const fontSize = () => sizeToken("type.code.output.fontSize");
  const lineHeight = () => fontSize() * sizeToken("type.code.output.lineHeight");
  let previousView: TerminalRef | undefined;
  let previousText = "";
  effect(() => {
    if (!ready()) return;
    const terminal = ref();
    const text = props.text;
    if (!terminal) return;
    const append = terminal === previousView && text.startsWith(previousText);
    if (!append) terminal.reset();
    const delta = append ? text.slice(previousText.length) : text;
    if (delta || !append) terminal.write(delta.replace(/\r?\n/g, "\r\n") + "\x1b[?25l");
    previousView = terminal;
    previousText = text;
  });
  return <View onLayout={event => ready.set(event.bounds.size.height > 0)} style={{ minWidth: 0 }}>
    <Terminal ref={ref.set} accessibilityLabel={props.label} fontFamily={useAppearance().monospace} fontSize={fontSize()}
      lineHeight={lineHeight()} style={{ minWidth: 0, backgroundColor: token("color.surface.scene"), borderRadius: sizeToken("radius.sm"),
        height: lineHeight() * (props.fixed ? 12 : Math.min(12, Math.max(2, props.text.split("\n").length + 1))) }} />
  </View>;
}

type InlineAction = Omit<ToolAction, "key"> & { testID?: string };
function InlineButton(props: { action?: InlineAction }) {
  return <If when={props.action}>{action => <Button label={action().label} onPress={action().onPress} size="xs" variant="quiet"
    testID={action().testID} disabled={action().disabled} leading={<If when={action().icon}>{paths => <Glyph paths={paths()} size={14} />}</If>} />}</If>;
}

interface FooterItem { key?: string; label?: string; value: JSX.Element; tone?: "danger" | "neutral" | "success" | "warning"; grow?: boolean; pushToEnd?: boolean }
function FooterDetails(props: { items?: readonly FooterItem[] }) {
  return <If when={Boolean(props.items?.length)}><View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
    <Each of={props.items ?? []}>{item => <TextLabel tone={item().tone === "danger" ? "danger" : item().tone === "success" ? "success" : item().tone === "warning" ? "warning" : "muted"}
      mono size={sizeToken("type.code.output.fontSize")} style={{ flexGrow: item().grow ? 1 : undefined, marginLeft: item().pushToEnd ? "auto" : undefined }}>
      {item().label ? `${item().label} ` : ""}{item().value}
    </TextLabel>}</Each>
  </View></If>;
}

export function CommandToolCard(props: TextCardState & { command?: string | null; emptyCommand?: string;
  copyAction?: InlineAction & { copied?: boolean; copiedLabel?: string }; interruptAction?: InlineAction; openAction?: InlineAction;
  commandAction?: JSX.Element; outputText?: string; output?: JSX.Element; outputAction?: JSX.Element; outputLabel?: string;
  outputSizing?: "fixed" | "content"; statusSummary?: string; reserveOutput?: boolean; waitingContent?: JSX.Element;
  footerItems?: readonly FooterItem[] }) {
  const command = () => props.command || props.emptyCommand;
  const copy = () => props.copyAction;
  return <ToolCard {...props} attention={props.attention ?? "prominent"} glyph={toolGlyphs.terminal}
    summary={props.summary ?? command()} statusLabel={props.statusLabel ?? props.statusSummary}
    trailing={<><InlineButton action={props.openAction} /><InlineButton action={props.interruptAction} />{props.trailing}</>}>
    <View style={{ flexDirection: "row", gap: space(2), alignItems: "center", minWidth: 0 }}>
      <View style={{ flex: 1, minWidth: 0 }}><ToolCode>{command()}</ToolCode></View>
      <If when={copy()}>{action => <InlineButton action={{ ...action(), label: action().copied ? action().copiedLabel ?? action().label : action().label }} />}</If>
      {props.commandAction}
    </View>
    <If when={props.outputText || props.output != null || props.reserveOutput} else={props.waitingContent}>
      <View style={{ gap: space(1), minWidth: 0 }}>
        <If when={props.outputLabel}>{label => <FlowBody strong>{label()}</FlowBody>}</If>
        {props.output ?? <CommandOutput text={props.outputText ?? ""} label={props.outputLabel} fixed={props.outputSizing === "fixed"} />}
        {props.outputAction}
      </View>
    </If>
    <FooterDetails items={props.footerItems} />
  </ToolCard>;
}

export function GitToolCard(props: TextCardState & { command: string; stdout?: JSX.Element; stderr?: JSX.Element; stderrLabel?: string;
  stderrTone?: "warning" | "danger"; statusSummary?: string; footerItems?: readonly FooterItem[]; errorMeta?: JSX.Element }) {
  return <ToolCard {...props} attention="prominent" glyph={toolGlyphs.branch} summary={props.summary ?? props.command}
    statusLabel={props.statusLabel ?? props.statusSummary}>
    <ToolCode>{props.command}</ToolCode><ToolCode>{props.stdout}</ToolCode><ToolCode tone={props.stderrTone ?? "danger"} label={props.stderrLabel}>{props.stderr}</ToolCode>
    {props.errorMeta}<FooterDetails items={props.footerItems} />
  </ToolCard>;
}

interface FileChange { additions: number | string; deletions: number | string; label: string }
function ChangeSummary(props: { change?: FileChange }) {
  return <If when={props.change}>{change => <View accessibilityLabel={change().label} style={{ flexDirection: "row", gap: space(1) }}>
    <TextLabel mono size={12} tone="success">+{change().additions}</TextLabel>
    <TextLabel mono size={12} tone="danger">−{change().deletions}</TextLabel>
  </View>}</If>;
}

function DiffPreview(props: { text?: string; label?: string }) {
  const tone = (line: string) => line.startsWith("+") && !line.startsWith("+++") ? "success"
    : line.startsWith("-") && !line.startsWith("---") ? "danger" : line.startsWith("@@") ? "accent" : "secondary";
  return <If when={props.text}><View accessibilityLabel={props.label} style={{ paddingHorizontal: flowSize("codeBlockPaddingInline"),
    paddingVertical: flowSize("codeBlockPaddingBlock"), borderRadius: sizeToken("radius.sm"), backgroundColor: token("color.surface.scene"), minWidth: 0 }}>
    <Each of={props.text?.split("\n") ?? []}>{line => <TextLabel mono size={sizeToken("type.code.output.fontSize")} tone={tone(line())}>{line()}</TextLabel>}</Each>
  </View></If>;
}

export function FileDiffToolCard(props: TextCardState & { path: string; pathLabel?: string; changeSummary?: FileChange;
  message?: JSX.Element; preview?: JSX.Element; textPreview?: string }) {
  return <ToolCard {...props} attention="prominent" glyph={toolGlyphs.file} summary={props.summary ?? props.path}
    trailing={<><ChangeSummary change={props.changeSummary} />{props.trailing}</>}>
    {props.preview ?? <DiffPreview text={props.textPreview} label={props.pathLabel ?? props.path} />}
    {props.message}
  </ToolCard>;
}

export function FileOperationToolCard(props: CardState & { actionLabel: string; operation: "delete" | "edit" | "write"; path: string;
  pathLabel?: string; changeSummary?: FileChange; onOpenFile?: InlineAction; preview?: JSX.Element;
  textPreview?: string; inlineMessage?: JSX.Element; statusDetail?: string }) {
  return <FileDiffToolCard {...props} action={props.actionLabel} path={props.path} pathLabel={props.pathLabel}
    message={props.inlineMessage} statusLabel={props.statusLabel ?? props.statusDetail}
    detailsAvailable={props.detailsAvailable ?? Boolean(props.preview || props.textPreview || props.inlineMessage || props.error || props.onToggle)}
    preview={props.operation === "delete" ? props.preview ?? <ToolCode>{props.path}</ToolCode> : props.preview}
    trailing={<><InlineButton action={props.onOpenFile} />{props.trailing}</>} />;
}

export function ReadFileToolCard(props: CardState & { action?: string; accessibleLabel?: string; content?: JSX.Element;
  path?: string; interactive?: boolean; details?: JSX.Element }) {
  return <ToolCard {...props} action={props.action ?? props.accessibleLabel ?? props.path ?? ""} summary={props.path}
    glyph={toolGlyphs.file} onOpen={props.interactive === false ? undefined : props.onOpen} detailsAvailable={props.detailsAvailable ?? Boolean(props.details)}
    trailing={props.content ?? props.trailing}>{props.details}</ToolCard>;
}

export interface SearchToolResult { key: string; title: string; description?: string; meta?: string; icon?: "directory" | "file" | "link"; url?: string; onOpen?: () => void }
export interface SearchToolCardProps extends CardState { action?: string; summary: string; details?: readonly ToolField[];
  results?: readonly SearchToolResult[]; moreResultsLabel?: string; resultText?: string; resultContent?: JSX.Element }

function SearchResult(props: { result: SearchToolResult }) {
  const icon = () => toolGlyphs[props.result.icon === "directory" ? "folder" : props.result.icon === "link" ? "link" : "file"];
  return <View style={{ gap: space(1), minWidth: 0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), minWidth: 0 }}>
      <Glyph paths={icon()} size={14} tone="muted" />
      <If when={props.result.url} else={<If when={props.result.onOpen} else={<FlowBody lines={1}>{props.result.title}</FlowBody>}>
        <Button label={props.result.title} variant="text" size="xs" onPress={() => props.result.onOpen?.()} />
      </If>}>
        <Link href={props.result.url!} onOpen={props.result.onOpen}><FlowBody tone="accent" lines={1}>{props.result.title}</FlowBody></Link>
      </If>
      <If when={props.result.meta}>{meta => <FlowBody tone="muted">{meta()}</FlowBody>}</If>
    </View>
    <If when={props.result.description}>{text => <FlowBody tone="secondary">{text()}</FlowBody>}</If>
  </View>;
}

function SearchResultsCard(props: SearchToolCardProps & { children?: JSX.Element }) {
  return <ToolCard {...props} action={props.action ?? props.summary} glyph={props.glyph ?? toolGlyphs.search}
    summary={props.action ? props.summary : undefined}>
    <ToolFields fields={props.details} />
    <Each of={props.results ?? []} key={row => row.key}>{result => <SearchResult result={result()} />}</Each>
    {props.children}{props.resultContent}<ToolCode>{props.resultText}</ToolCode>
    <If when={props.moreResultsLabel}>{label => <FlowBody tone="muted">{label()}</FlowBody>}</If>
  </ToolCard>;
}

export type GrepSearchBlock = { key: string; path: string; lines: readonly { lineNumber: number; text: string; kind: "match" | "context"; gapBefore?: boolean }[];
  onOpen?: () => void; meta?: string };

export function GrepSearchToolCard(props: SearchToolCardProps & { resultBlocks?: readonly GrepSearchBlock[] }) {
  return <SearchResultsCard {...props}>
    <Each of={props.resultBlocks ?? []} key={block => block.key}>{block => <View style={{ gap: space(1), minWidth: 0 }}>
      <SearchResult result={{ key: block().key, title: block().path, onOpen: block().onOpen, meta: block().meta }} />
      <Each of={block().lines} key={line => line.lineNumber}>{line => <TextLabel mono size={12}
        tone={line().kind === "match" ? "accent" : "secondary"} style={{ marginTop: line().gapBefore ? space(1) : 0 }}>
        {line().lineNumber}  {line().text}
      </TextLabel>}</Each>
    </View>}</Each>
  </SearchResultsCard>;
}

export function GlobSearchToolCard(props: SearchToolCardProps) { return <SearchResultsCard {...props} glyph={toolGlyphs.file} />; }
export function DirectoryListToolCard(props: SearchToolCardProps) { return <SearchResultsCard {...props} glyph={toolGlyphs.folder} />; }
export function WebSearchToolCard(props: SearchToolCardProps) { return <SearchResultsCard {...props} glyph={toolGlyphs.link} />; }

export function WebFetchToolCard(props: CardState & { action?: string; title: string; url?: string; content?: JSX.Element;
  contentLabel?: string; details?: readonly ToolField[]; copyAction?: JSX.Element; onOpenUrl?: () => void; openUrlLabel?: string }) {
  return <ToolCard {...props} action={props.action ?? props.title} summary={props.action ? props.title : props.url}
    glyph={toolGlyphs.link}>
    <If when={props.url}>{url => <Link href={url()} onOpen={props.onOpenUrl} label={props.openUrlLabel}>
      <FlowBody tone="accent">{url()}</FlowBody>
    </Link>}</If>
    <ToolFields fields={props.details} />
    <If when={props.content != null} else={props.emptyContent}>
      <If when={props.contentLabel}>{label => <FlowBody strong>{label()}</FlowBody>}</If>
      <FlowBody>{props.content}</FlowBody>
    </If>
    {props.copyAction}
  </ToolCard>;
}

export function RunCodeToolCard(props: TextCardState & { program?: JSX.Element; programLabel?: string; output?: JSX.Element; outputLabel?: string }) {
  return <ToolCard {...props} glyph={toolGlyphs.terminal}><ToolCode label={props.programLabel}>{props.program}</ToolCode>
    <ToolCode label={props.outputLabel}>{props.output}</ToolCode></ToolCard>;
}

export function DefaultToolCard(props: CardState & { toolName: string; displayName?: string; summary?: string; description?: JSX.Element;
  inputLabel?: string; inputPreview?: JSX.Element; resultLabel?: string; resultPreview?: JSX.Element; onInputOpenChange?: (open: boolean) => void }) {
  return <ToolCard {...props} action={props.displayName ?? props.toolName} summary={props.summary} onExpandedChange={open => {
    props.onExpandedChange?.(open);
    props.onInputOpenChange?.(open);
  }}>
    <If when={props.description != null}><FlowBody>{props.description}</FlowBody></If>
    <ToolCode label={props.inputLabel}>{props.inputPreview}</ToolCode><ToolCode label={props.resultLabel}>{props.resultPreview}</ToolCode>
  </ToolCard>;
}

export function ViewImageToolCard(props: CardState & { action?: string; alt: string; source?: ImageProps["src"]; statusText?: string; imageFailed?: boolean;
  errorText?: JSX.Element; width?: number; height?: number; previewLabel: string; lightboxTitle?: string; lightboxActions?: JSX.Element;
  lightboxOpen?: boolean; onOpenPreview?: () => void; onLightboxClose?: () => void; onImageError?: () => void }) {
  const open = signal(false);
  const failedSource = signal<ImageProps["src"]>();
  const failed = () => props.imageFailed || Boolean(props.source && failedSource() === props.source);
  const show = () => { if (props.lightboxOpen === undefined) open.set(true); props.onOpenPreview?.(); };
  const close = () => { if (props.lightboxOpen === undefined) open.set(false); props.onLightboxClose?.(); };
  return <>
    <ToolCard {...props} action={props.action ?? props.alt} glyph={toolGlyphs.image} summary={props.statusText}
      error={failed() ? props.errorText ?? props.error : props.error} defaultExpanded={props.defaultExpanded ?? true}>
      <If when={props.source && !failed()}>
        <Button label={props.previewLabel} onPress={show} variant="quiet" size="xs" style={{ paddingHorizontal: 0, overflow: "hidden" }}>
          <Image src={props.source!} accessibilityLabel={props.alt} onError={() => { failedSource.set(props.source); props.onImageError?.(); }}
            style={{ width: props.width ?? 160, height: props.height ?? 112, objectFit: "contain", borderRadius: sizeToken("radius.md") }} />
        </Button>
      </If>
    </ToolCard>
    <Dialog open={props.lightboxOpen ?? open()} title={props.lightboxTitle ?? props.alt} onOpenChange={next => { if (!next) close(); }} footer={props.lightboxActions}>
      <If when={props.source}><Image src={props.source!} accessibilityLabel={props.alt}
        style={{ width: "100%", height: Math.min(320, windowSize().height * 0.65), objectFit: "contain" }} /></If>
    </Dialog>
  </>;
}

export function TodoToolCard(props: CardState & { title: string; summary?: string; completedCount: number; totalCount: number;
  items: readonly { key: string; content: JSX.Element; status: "cancelled" | "completed" | "in_progress" | "pending" }[]; progressLabel?: string; mode?: "compact" | "standard" }) {
  return <ToolCard {...props} action={props.title} summary={props.summary} glyph={toolGlyphs.check} trailing={<>
    <TextLabel size={12} mono tone="muted">{props.progressLabel ?? `${props.completedCount}/${props.totalCount}`}</TextLabel>{props.trailing}
  </>}>
    <If when={props.mode !== "compact"}>
      <Each of={props.items} key={item => item.key}>{item => <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space(2) }}>
        <Glyph size={14} paths={item().status === "completed" ? toolGlyphs.check : item().status === "in_progress" ? toolGlyphs.clock
          : [item().status === "cancelled" ? "M7 12h10" : "M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"]}
          tone={item().status === "completed" ? "success" : item().status === "in_progress" ? "accent" : "muted"} />
        <FlowBody tone={item().status === "cancelled" ? "muted" : undefined}>{item().content}</FlowBody>
      </View>}</Each>
    </If>
  </ToolCard>;
}

export function ListModelsToolCard(props: TextCardState & { models: readonly { key: string; name: string; provider?: string; id?: string }[];
  modelsLabel?: string; modelIdLabel?: string; query?: string; queryLabel?: string; resultText?: string }) {
  return <ToolCard {...props} glyph={toolGlyphs.agent}>
    <If when={props.query && props.queryLabel}><ToolFields fields={[{ label: props.queryLabel!, value: props.query }]} /></If>
    <ToolRecords label={props.modelsLabel} empty={props.emptyContent} records={props.models.map(model => ({ key: model.key, title: model.name,
      description: model.provider, fields: model.id && props.modelIdLabel ? [{ label: props.modelIdLabel, value: model.id }] : undefined }))} />
    <ToolCode>{props.resultText}</ToolCode>
  </ToolCard>;
}

export function ControlHubToolCard(props: TextCardState & { domain: "browser" | "terminal" | "meta" | "unknown";
  fields?: readonly ToolField[]; records?: readonly ToolRecord[]; resultLabel?: string; resultText?: string; resultVariant?: "code" | "prose";
  resultDetailsText?: string; resultDetailsLabel?: string; notices?: readonly string[]; noticesLabel?: string; paramsText?: string;
  paramsLabel?: string; onParamsOpenChange?: () => void; images?: readonly { src: string; alt: string }[] }) {
  return <ToolCard {...props} glyph={toolGlyphs[props.domain === "browser" ? "window" : props.domain === "terminal" ? "terminal" : "settings"]}
    onExpandedChange={open => { props.onExpandedChange?.(open); props.onParamsOpenChange?.(); }}>
    <ToolFields fields={props.fields} /><If when={props.records}><ToolRecords records={props.records} /></If>
    <ToolCode label={props.paramsLabel}>{props.paramsText}</ToolCode>
    <If when={props.resultVariant === "prose"} else={<ToolCode label={props.resultLabel}>{props.resultText}</ToolCode>}>
      <If when={props.resultLabel}>{label => <FlowBody strong>{label()}</FlowBody>}</If><FlowBody>{props.resultText}</FlowBody>
    </If>
    <ToolCode label={props.resultDetailsLabel}>{props.resultDetailsText}</ToolCode>
    <If when={props.notices?.length}><FlowBody strong>{props.noticesLabel}</FlowBody>
      <Each of={props.notices ?? []}>{notice => <FlowBody tone="muted">{notice()}</FlowBody>}</Each></If>
    <Each of={props.images ?? []} key={image => image.src}>{image => <Image src={image().src} accessibilityLabel={image().alt}
      style={{ width: 240, maxWidth: "100%", height: 145, objectFit: "contain" }} />}</Each>
  </ToolCard>;
}

interface SessionCardProps extends TextCardState { fields?: readonly ToolField[]; records?: readonly ToolRecord[];
  message?: JSX.Element; messageLabel?: string; sessions?: readonly { key: string; id: string; name?: string; agentType?: string }[];
  emptyState?: JSX.Element; openAction?: InlineAction; resultLabel?: string }

function SessionCard(props: SessionCardProps) {
  return <ToolCard {...props} trailing={<><InlineButton action={props.openAction} />{props.trailing}</>}>
    <ToolFields fields={props.fields} />
    <ToolCode label={props.messageLabel}>{props.message}</ToolCode>
    <If when={props.records || props.sessions || props.emptyState}>
      <ToolRecords label={props.resultLabel} empty={props.emptyState} records={props.records ?? props.sessions?.map(session => ({
        key: session.key, title: session.name ?? session.id, state: session.agentType, description: session.name ? session.id : undefined,
      }))} />
    </If>
  </ToolCard>;
}
export function SessionControlToolCard(props: SessionCardProps) { return <SessionCard {...props} glyph={toolGlyphs.agent} />; }
export function SessionMessageToolCard(props: SessionCardProps) { return <SessionCard {...props} glyph={toolGlyphs.chat} />; }
export function CronToolCard(props: SessionCardProps & { timeQuery?: boolean }) {
  return <SessionCard {...props} glyph={toolGlyphs.clock} attention={props.timeQuery ? "ambient" : props.attention} />;
}

export function ContextCompressionToolCard(props: CardState & { title: string; summary?: string; processingText?: string }) {
  return <ToolCard {...props} action={props.title} summary={props.summary ?? props.processingText} glyph={toolGlyphs.layers}
    attention="prominent" detailsAvailable={props.detailsAvailable ?? Boolean(props.error)} />;
}

export function AgentControlToolCard(props: CardState & { agentName: string; action?: string; summary?: string; avatar?: JSX.Element;
  onOpenAgent?: () => void; openAgentLabel?: string; preview?: { agentType: string; model: string; labels: { agentType: string; model: string } } }) {
  return <ToolCard {...props} action={props.agentName} summary={props.summary ?? props.action} leading={props.avatar}
    glyph={toolGlyphs.agent} attention="prominent" detailsAvailable={props.detailsAvailable ?? Boolean(props.preview || props.error)}
    trailing={<><If when={props.onOpenAgent && props.openAgentLabel}><Button label={props.openAgentLabel!} onPress={props.onOpenAgent!}
      size="xs" variant="text" /></If>{props.trailing}</>}>
    <If when={props.preview}>{preview => <ToolFields fields={[{ label: preview().labels.agentType, value: preview().agentType },
      { label: preview().labels.model, value: preview().model }]} />}</If>
  </ToolCard>;
}

interface ActivityCardProps extends TextCardState { details?: JSX.Element; detailsTitle?: string; extra?: JSX.Element }
function ActivityCard(props: ActivityCardProps) {
  return <ToolCard {...props} detailsAvailable={props.detailsAvailable ?? Boolean(props.details || props.error || props.onToggle)}
    trailing={<>{props.trailing}{props.extra}</>}><ToolCode label={props.detailsTitle}>{props.details}</ToolCode></ToolCard>;
}
export function AgentWaitToolCard(props: ActivityCardProps & { agents?: readonly { key: string; label: string; avatar?: JSX.Element; state?: JSX.Element;
  onOpen?: () => void }[] }) {
  return <ActivityCard {...props} glyph={toolGlyphs.agent} extra={<View style={{ flexDirection: "row", gap: space(1) }}>
    <Each of={props.agents ?? []} key={agent => agent.key}>{agent => <If when={agent().onOpen} else={<View accessibilityLabel={agent().label}>
      {agent().avatar ?? <FlowBody>{agent().label}</FlowBody>}{agent().state}</View>}>
      <Button label={agent().label} size="xs" variant="quiet" onPress={() => agent().onOpen?.()}>{agent().avatar}{agent().state}</Button>
    </If>}</Each>{props.extra}
  </View>} />;
}
export function GetToolSpecToolCard(props: ActivityCardProps) { return <ActivityCard {...props} glyph={toolGlyphs.info} />; }
export function SkillToolCard(props: ActivityCardProps) { return <ActivityCard {...props} glyph={toolGlyphs.book} />; }
export function TerminalControlToolCard(props: ActivityCardProps) { return <ActivityCard {...props} glyph={toolGlyphs.terminal} />; }

export function ReviewSummaryToolCard(props: CardState & { action?: string; title: string; summary: string; changedFiles?: readonly string[];
  fileCountLabel?: string; filesLabel?: string; onOpenFile?: (path: string) => void }) {
  return <ToolCard {...props} action={props.action ?? props.title} summary={props.action ? props.title : props.summary}
    glyph={toolGlyphs.check} attention="prominent" statusLabel={props.statusLabel ?? props.fileCountLabel}>
    <FlowBody>{props.summary}</FlowBody>
    <If when={props.filesLabel}>{label => <FlowBody strong>{label()}</FlowBody>}</If>
    <Each of={props.changedFiles ?? []}>{path => <SearchResult result={{ key: path(), title: path(),
      onOpen: props.onOpenFile ? () => props.onOpenFile?.(path()) : undefined }} />}</Each>
  </ToolCard>;
}

interface PageCardProps extends CardState { action: string; subject: string; version?: string; fields?: readonly ToolField[] }
function PageCard(props: PageCardProps) {
  return <ToolCard {...props} summary={props.subject} statusLabel={props.statusLabel ?? props.version} attention="prominent">
    <ToolFields fields={props.fields} />
  </ToolCard>;
}
export function PageDeployToolCard(props: PageCardProps) { return <PageCard {...props} glyph={toolGlyphs.upload} />; }
export function PagePublishToolCard(props: PageCardProps) { return <PageCard {...props} glyph={toolGlyphs.link} />; }
