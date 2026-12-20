import type { GlyphArtwork } from "@openbitfun/nsh-ui";
import { signal, View } from "nsh";
import { IconButton, Select } from "@openbitfun/nsh-ui";
import * as cards from "@openbitfun/nsh-ui/flow-chat";
import { productOwnedToolNames } from "@openbitfun/flow-chat-presentation/registry";
import { execScenarios, execSnapshot, type ExecToolName } from "@openbitfun/flow-chat-presentation/scenarios";
import type { LabTranslate } from "../src/nativeLabContract";
import { mockToolCoverage, toolGroups, type MockToolScope } from "../src/preview/flowChatMockToolsData";
import { semanticToolExample, type SemanticToolCardName } from "../src/preview/semanticToolExample";
import { icons, LabText, size, space } from "./chrome";
import { FlowBody, FlowCard, ScenarioCommand, flowSize } from "./ConversationCards";
import { Code } from "./SpecimenTools";

const semanticCards = {
  GoalToolCard: cards.GoalToolCard, AgentRosterToolCard: cards.AgentRosterToolCard, SessionHistoryToolCard: cards.SessionHistoryToolCard,
  ImageAnalysisToolCard: cards.ImageAnalysisToolCard, TimeToolCard: cards.TimeToolCard, McpResourceToolCard: cards.McpResourceToolCard,
  WorktreeToolCard: cards.WorktreeToolCard, PortForwardToolCard: cards.PortForwardToolCard, ReviewPlatformToolCard: cards.ReviewPlatformToolCard,
  FrontendWorkbenchToolCard: cards.FrontendWorkbenchToolCard, MiniAppFinalizeToolCard: cards.MiniAppFinalizeToolCard,
  MarketplacePublishToolCard: cards.MarketplacePublishToolCard, PlaybookToolCard: cards.PlaybookToolCard, DesktopCardToolCard: cards.DesktopCardToolCard,
} satisfies Record<SemanticToolCardName, (props: cards.SemanticToolCardProps) => ReturnType<typeof cards.GoalToolCard>>;
export type ToolEntry = typeof mockToolCoverage[number];
const locations = ["src/nsh-ui/src/ui/toolCards.tsx", "design-system/packages/nsh-ui/src/flowChatEntry.ts"];
const fixtureImage = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='320' viewBox='0 0 320 320'%3E%3Crect width='320' height='320' rx='32' fill='%23232a35'/%3E%3Cpath d='M60 235l64-76 42 45 31-36 63 67z' fill='%237e8ca3'/%3E%3Ccircle cx='224' cy='91' r='25' fill='%23c6cfdb'/%3E%3C/svg%3E";

export const visibleTools = (scope: MockToolScope) => mockToolCoverage.filter(({ group }) => scope === "all" || group === scope);
const isSemanticCard = (name: string): name is SemanticToolCardName => Object.hasOwn(semanticCards, name);

export function ConversationToolFilter(props: { t: LabTranslate; scope: MockToolScope; onChange: (scope: MockToolScope) => void }) {
  const t = props.t;
  return <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(3), flexShrink: 0 }}>
    <Select label={t("flowChat.mock.toolGroup")} value={props.scope} onChange={props.onChange}
      items={(["all", ...toolGroups] as const).map(value => ({ value, title: t(`flowChat.mock.tools.${value}`) }))} />
    <FlowBody tone="secondary">{t("flowChat.mock.coverage", { visible: visibleTools(props.scope).length, total: mockToolCoverage.length })}</FlowBody>
  </View>;
}

export function ConversationToolGallery(props: { t: LabTranslate; scope: MockToolScope }) {
  return <Each of={toolGroups.filter(group => props.scope === "all" || props.scope === group)}>{group =>
    <View role="group" accessibilityLabel={props.t(`flowChat.mock.tools.${group()}`)} style={{ gap: flowSize("flowItemGap"), minWidth: 0 }}>
      <FlowBody strong>{props.t(`flowChat.mock.tools.${group()}`)}</FlowBody>
      <Each of={visibleTools(props.scope).filter(entry => entry.group === group())} key={entry => entry.tool}>
        {entry => <ConversationTool t={props.t} entry={entry()} />}
      </Each>
    </View>}
  </Each>;
}

export function ConversationToolNotice(props: { t: LabTranslate }) {
  return <View style={{ gap: space(1), paddingHorizontal: flowSize("contentPaddingInline") }}>
    <FlowBody tone="secondary">{props.t("flowChat.mock.productOwned")}</FlowBody>
    <Code>{[...productOwnedToolNames, "mcp__*"].join(" · ")}</Code>
  </View>;
}

function Fields(props: { fields: readonly { label: string; value: string }[] }) {
  return <Each of={props.fields} key={field => field.label}>{field => <View style={{ flexDirection: "row", gap: space(2), minWidth: 0, alignItems: "flex-start" }}>
    <View style={{ minWidth: Math.min(105, size("control.toolCard.fieldLabelWidth")) }}><FlowBody tone="muted">{field().label}</FlowBody></View>
    <View style={{ flex: 1, minWidth: 0 }}><Code>{field().value}</Code></View>
  </View>}</Each>;
}

function SemanticExample(props: { t: LabTranslate; name: SemanticToolCardName; tool: string; state: string; interactive: boolean }) {
  const Component = semanticCards[props.name];
  const example = () => semanticToolExample(props.name, props.tool, props.state, props.t);
  return <Component {...example()} defaultExpanded={props.state === "expanded" || props.state === "error"}
    detailsAvailable={props.interactive ? undefined : false}
    previewState={props.state === "hover" ? "hover" : undefined}
    statusLabel={example().requiresConfirmation ? props.t("flowChat.toolCards.approval.waiting") : undefined} />;
}

function SampleImage(props: { t: LabTranslate; state: string; interactive: boolean }) {
  const alt = "FlowChat preview sample";
  const open = signal(false);
  const status = props.state === "loading" ? "running" : props.state === "error" ? "error" : "completed";
  return <cards.ViewImageToolCard action="View image" alt={alt} status={status}
    statusText={status === "running" ? props.t("components.preview.flowChat.running") : "Viewed image"}
    error={status === "error" ? props.t("components.preview.flowChat.failed") : undefined}
    source={status === "completed" ? fixtureImage : undefined} width={150} height={150} previewLabel="Open image preview"
    lightboxOpen={open()} onOpenPreview={() => { if (props.interactive) open.set(true); }} onLightboxClose={() => open.set(false)}
    lightboxActions={<IconButton label={props.t("settings.close")} paths={icons.close} onPress={() => open.set(false)} />} />;
}

type ToolExample = {
  label: string;
  glyph: GlyphArtwork;
  summary?: string;
  prominent?: boolean;
  fields?: readonly { label: string; value: string }[];
  details?: readonly string[];
};
const toolsWithDetails: Partial<Record<ToolEntry["tool"], ToolExample>> = {
  LS: { label: "Search:", summary: "List src/ · 18 entries", glyph: icons.search, details: [locations[0]!, "components/"] },
  Glob: { label: "Search files:", summary: "Find **/*.tsx · 42 files", glyph: icons.search, details: locations },
  Grep: { label: "Search text:", summary: "Search ToolCard · 27 matches", glyph: icons.search, details: ["FlowToolCard.tsx:42\nindex.ts:88\nREADME.md:17"] },
  WebSearch: { label: "Search:", summary: "Search FlowChat component architecture · 3 results", glyph: icons.search,
    details: ["FlowChat tool cards", "Reusable FlowChat card anatomy and migration boundary.", "https://openbitfun.com/docs/flow-chat", locations[1]!] },
  WebFetch: { label: "WebFetch", summary: "FlowChat architecture", glyph: icons.window,
    details: ["https://openbitfun.com/docs/flow-chat", "markdown · 96 chars", "FlowChat components expose stable semantic props and public data contracts."] },
  RunCode: { label: "RunCode", summary: "Verify the independent FlowChat package", glyph: icons.code,
    fields: [{ label: "Program", value: "await verifyDesignSystem();" }, { label: "Output", value: "packages built\ncontracts verified" }] },
  AgentSendInput: { label: "SessionMessage", glyph: icons.chat, fields: [{ label: "Session", value: "review-42" },
    { label: "Workspace", value: "OpenBitFun" }, { label: "Message", value: "Please verify the public FlowChat component contract." }] },
  SessionControl: { label: "SessionControl", glyph: icons.bot, fields: [{ label: "Session", value: "review-42" },
    { label: "Workspace", value: "OpenBitFun" }], details: ["UI audit · review"] },
  Cron: { label: "Scheduled job:", summary: "Created Nightly repository review", glyph: cards.toolGlyphs.clock,
    fields: [{ label: "Schedule:", value: "Every 30 minutes" }, { label: "Next run:", value: "Today 14:30" }, { label: "Enabled:", value: "Yes" },
      { label: "Job id:", value: "job_7f3a91" }, { label: "Payload", value: "Summarize the open pull requests and report blockers." }] },
  ReviewSessionSummary: { label: "Review: 0 issues", summary: "No blocking issues found in the component boundary.", glyph: icons.code,
    prominent: true, details: ["Changed files · 2 files", "FlowToolCard.tsx", "registry.ts"] },
};

export function DetailsExample(props: { t: LabTranslate; example: ToolExample; state?: string; interactive?: boolean }) {
  const open = signal(props.state === "expanded" || props.state === "error");
  const example = () => props.example;
  const summary = () => props.state === "loading" ? props.t("components.preview.flowChat.running")
    : props.state === "error" ? props.t("components.preview.flowChat.failed") : example().summary;
  return <FlowCard label={example().label} summary={summary()} glyph={example().glyph} prominent={example().prominent}
    expanded={open()} live={props.state === "loading"} tone={props.state === "error" ? "danger" : undefined}
    statusLabel={props.state === "confirmation" ? props.t("flowChat.toolCards.approval.waiting") : undefined}
    previewState={props.state === "hover" ? "hover" : undefined}
    onToggle={props.interactive !== false && (example().fields || example().details) ? () => open.update(value => !value) : undefined}>
    <Fields fields={example().fields ?? []} />
    <Each of={example().details ?? []}>{line => <FlowBody>{line()}</FlowBody>}</Each>
  </FlowCard>;
}

export function ConversationTool(props: { t: LabTranslate; entry: ToolEntry; state?: string; interactive?: boolean }) {
  const t = props.t;
  const { tool, component } = props.entry;
  const state = props.state ?? "default";
  const interactive = props.interactive !== false;
  const status = state === "loading" ? "running" : state === "confirmation" ? "pending_confirmation" : state === "error" ? "error" : "completed";
  const preview = { status, defaultExpanded: state === "expanded" || state === "error",
    detailsAvailable: interactive ? undefined : false, previewState: state === "hover" ? "hover" : undefined } as const;
  if (isSemanticCard(component)) return <SemanticExample t={t} name={component} tool={tool} state={state} interactive={interactive} />;
  if (component === "CommandToolCard") {
    const command = execScenarios.find(({ id }) => id === `${tool}-lifecycle`)!;
    const frame = state === "loading" ? command.steps[1]! : state === "error"
      ? execScenarios.find(({ id }) => id === `${tool}-error`)!.steps[1]! : command.steps.at(-1)!;
    const item = state === "confirmation" ? execSnapshot(tool as ExecToolName, { status: "pending_confirmation" }) : frame.item;
    return <ScenarioCommand t={t} item={item} elapsed={frame.at} initialExpanded={state === "expanded"} interactive={interactive} hover={state === "hover"} />;
  }
  if (component === "FileOperationToolCard" || component === "FileDiffToolCard") {
    const write = tool === "Write";
    const remove = tool === "Delete";
    const diff = tool === "GetFileDiff";
    const path = write ? "src/nsh-ui/src/ui/NewCard.tsx" : remove ? "dist/stale-preview.js" : "design-system/packages/nsh-ui/src/toolCard.tsx";
    const changeSummary = remove ? undefined : { label: t("flowChat.mock.changes"), additions: write ? 86 : 12, deletions: write ? 0 : 4 };
    const error = status === "error" ? t("components.preview.flowChat.fileErrorMessage") : undefined;
    const statusLabel = status === "pending_confirmation" ? t("flowChat.toolCards.approval.waiting") : undefined;
    if (diff) return <cards.FileDiffToolCard {...preview} action="GetFileDiff:" path={path} changeSummary={changeSummary}
      error={error} statusLabel={statusLabel} textPreview="- legacy shell\n+ public component" />;
    return <cards.FileOperationToolCard {...preview} operation={write ? "write" : remove ? "delete" : "edit"} path={path} changeSummary={changeSummary}
      error={error} statusLabel={statusLabel} actionLabel={t(write ? "components.preview.flowChat.writeFile" : remove ? "components.preview.flowChat.deleteFile" : "components.preview.flowChat.editFile")}
      textPreview={remove ? undefined : `- legacyToolCard\n+ ${write ? "NewCard" : "FlowChatComponentPreview"}`} />;
  }
  if (component === "ViewImageToolCard") return <SampleImage t={t} state={state} interactive={interactive} />;
  if (component === "TodoToolCard") return <cards.TodoToolCard {...preview} title="Tasks" summary="Migrate FlowChat adapter" completedCount={1} totalCount={3}
    items={[{ key: "design", content: "Define public component", status: "completed" }, { key: "adapt", content: "Migrate FlowChat adapter", status: "in_progress" },
      { key: "css", content: "Remove legacy CSS", status: "pending" }]} />;
  if (component === "ReadFileToolCard") return <cards.ReadFileToolCard {...preview}
    action={t(state === "loading" ? "components.preview.flowChat.readingFile" : "components.preview.flowChat.readFile")}
    path={state === "error" ? t("components.preview.flowChat.readFailed") : locations[0]} />;
  if (component === "ListModelsToolCard") return <cards.ListModelsToolCard {...preview} action={t("runtimeCards.modelsTitle")} models={[]}
    emptyContent={<FlowBody>{t("runtimeCards.emptyModels")}</FlowBody>} />;
  if (component === "ControlHubToolCard") return <cards.ControlHubToolCard {...preview} action={t("runtimeCards.controlTitle")}
    domain="meta" summary="meta.capabilities" fields={[{ label: t("runtimeCards.controlTitle"), value: "meta.capabilities" }]} />;
  if (component === "PageDeployToolCard" || component === "PagePublishToolCard") {
    const Component = component === "PageDeployToolCard" ? cards.PageDeployToolCard : cards.PagePublishToolCard;
    return <Component {...preview} action={component === "PageDeployToolCard" ? "PageDeploy:" : "PagePublish:"} subject="flow-chat-cards"
      version="v42" fields={[{ label: "Slug", value: "flow-chat-cards" }, { label: "Version", value: "v42" }]} />;
  }
  if (component === "ContextCompressionToolCard") return <cards.ContextCompressionToolCard {...preview}
    title={t("components.preview.flowChat.contextCompression")}
    summary={t(state === "loading" ? "components.preview.flowChat.contextProcessing" : state === "error" ? "components.preview.flowChat.contextError" : "components.preview.flowChat.contextSummary")} />;
  if (component === "AgentControlToolCard") return <cards.AgentControlToolCard {...preview} agentName="reviewer"
    summary="Review the shared FlowChat card boundary" openAgentLabel="Open agent" onOpenAgent={() => {}} />;
  const details = toolsWithDetails[tool === "SessionMessage" ? "AgentSendInput" : tool];
  const example = { ...preview, action: details?.label ?? `${tool}:`, summary: details?.summary ?? t(state === "loading"
    ? "components.preview.flowChat.running" : state === "error" ? "components.preview.flowChat.failed" : "components.preview.flowChat.completed") };
  const results = (details?.details ?? []).map((title, index) => ({ key: String(index), title }));
  switch (component) {
    case "DirectoryListToolCard": return <cards.DirectoryListToolCard {...example} results={results} />;
    case "GlobSearchToolCard": return <cards.GlobSearchToolCard {...example} results={results} />;
    case "GrepSearchToolCard": return <cards.GrepSearchToolCard {...example} resultText={details?.details?.join("\n")} />;
    case "WebSearchToolCard": return <cards.WebSearchToolCard {...example} results={results} />;
    case "WebFetchToolCard": return <cards.WebFetchToolCard {...example} title={example.summary} url="https://openbitfun.com/docs/flow-chat"
      content={details?.details?.at(-1)} />;
    case "RunCodeToolCard": return <cards.RunCodeToolCard {...example} program={details?.fields?.[0]?.value} programLabel={details?.fields?.[0]?.label}
      output={details?.fields?.[1]?.value} outputLabel={details?.fields?.[1]?.label} />;
    case "SessionControlToolCard": return <cards.SessionControlToolCard {...example} fields={details?.fields} records={results} />;
    case "SessionMessageToolCard": return <cards.SessionMessageToolCard {...example} fields={details?.fields} />;
    case "CronToolCard": return <cards.CronToolCard {...example} fields={details?.fields} />;
    case "GetToolSpecToolCard": return <cards.GetToolSpecToolCard {...example} details={details?.details?.join("\n")} />;
    case "SkillToolCard": return <cards.SkillToolCard {...example} details={details?.details?.join("\n")} />;
    case "ReviewSummaryToolCard": return <cards.ReviewSummaryToolCard {...example} title={example.action} />;
    case "AgentWaitToolCard": return <cards.AgentWaitToolCard {...example} />;
  }
}
