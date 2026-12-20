import { signal, View } from "nsh";
import * as ui from "../src/index";

export function flowSpecimens() {
  const open = signal(false);
  const text = signal("");
  const outcome = signal("");
  const completed = { status: "completed" } as const;
  const expanded = { ...completed, defaultExpanded: true } as const;
  const records = [{ key: "project", title: "OpenBitFun", description: "Workspace files", state: "Ready" }];
  const fields = [{ label: "Workspace", value: "OpenBitFun" }];
  const path = "src/components/Button.tsx";
  const diff = "@@ -1 +1 @@\n-Old button\n+Shared Button";
  const fileChange = { additions: 1, deletions: 1, label: "One addition and one deletion" };
  const actions = [{ key: "open", label: "Open details", onPress: () => outcome.set("Details opened") }];
  const group = { summary: "Read 2 files", counts: { read: 2, search: 0, command: 0 }, itemCount: 2 };
  const groupContent = () => <ui.ReadFileToolCard {...completed} action="Read file" path={path} />;
  const previewSrc = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2024%2024'%3E%3Cpath%20d='M2%202h20v20H2z'%20fill='currentColor'/%3E%3C/svg%3E";
  return {
    GoalToolCard: () => <ui.GoalToolCard {...expanded} action="Update goal" summary="Unify component styles" records={records} />,
    AgentRosterToolCard: () => <ui.AgentRosterToolCard {...expanded} action="List agents" records={[{ key: "review", title: "Reviewer", state: "Ready", actions }]} />,
    SessionHistoryToolCard: () => <ui.SessionHistoryToolCard {...expanded} action="Session history" records={records} recordsLabel="Recent sessions" />,
    ImageAnalysisToolCard: () => <ui.ImageAnalysisToolCard {...expanded} action="Inspect image" sections={[{ key: "summary", label: "Description", content: "An app with two panes" }]} />,
    TimeToolCard: () => <ui.TimeToolCard {...expanded} action="Get time" fields={[{ label: "Local time", value: "10:42" }]} />,
    McpResourceToolCard: () => <ui.McpResourceToolCard {...expanded} action="List resources" records={records} />,
    WorktreeToolCard: () => <ui.WorktreeToolCard {...expanded} action="Prepare worktree" fields={fields} outcome={{ label: "Ready", tone: "success" }} />,
    PortForwardToolCard: () => <ui.PortForwardToolCard {...expanded} action="Forward port" connection={{ from: "127.0.0.1:4178", to: "127.0.0.1:4178" }} />,
    ReviewPlatformToolCard: () => <ui.ReviewPlatformToolCard {...expanded} action="Summarize review" records={records} outcome={{ label: "Reviewed", tone: "success" }} />,
    FrontendWorkbenchToolCard: () => <ui.FrontendWorkbenchToolCard {...expanded} action="Open workbench" fields={fields} actions={actions} />,
    MiniAppFinalizeToolCard: () => <ui.MiniAppFinalizeToolCard {...expanded} action="Prepare app" outcome={{ label: "Built", tone: "success" }} fields={fields} />,
    MarketplacePublishToolCard: () => <ui.MarketplacePublishToolCard {...expanded} action="Prepare listing" status="pending_confirmation"
      statusLabel="Waiting for approval" notice="Review the listing before publishing" />,
    PlaybookToolCard: () => <ui.PlaybookToolCard {...expanded} action="Open playbook" ordered records={records} />,
    DesktopCardToolCard: () => <ui.DesktopCardToolCard {...expanded} action="Open desktop card" summary="Workspace status" fields={fields} />,
    AgentControlToolCard: () => <ui.AgentControlToolCard {...expanded} agentName="Reviewer" summary="Reviewing shared components"
      onOpenAgent={() => outcome.set("Reviewer opened")} openAgentLabel="Open agent" preview={{ agentType: "Review", model: "Default",
        labels: { agentType: "Type", model: "Model" } }} />,
    AgentWaitToolCard: () => <ui.AgentWaitToolCard action="Wait for agents" status="waiting" agents={[{ key: "reviewer", label: "Reviewer", state: <ui.StatusPill label="Reviewing" /> }]} />,
    AmbientToolCard: () => <ui.AmbientToolCard {...expanded} action="Read file" summary={path} glyph={ui.toolGlyphs.file}><ui.ToolCode>{path}</ui.ToolCode></ui.AmbientToolCard>,
    AskUser: () => <View style={{ gap: 8 }}><ui.AskUser questions={[{ id: "scope", label: "Workspace", prompt: "Which workspace should I inspect?",
      options: [{ value: "local", label: "Local workspace" }, { value: "remote", label: "Remote workspace" }],
      customOption: { value: "custom", label: "Another workspace", inputLabel: "Workspace name", inputTestID: "ask-workspace-name" } }]}
      state={outcome() === "Submitted" ? "submitted" : "asking"} submitLabel="Submit" onSubmit={() => outcome.set("Submitted")} />
      <ui.TextLabel>{outcome()}</ui.TextLabel></View>,
    ChatComposer: () => <ui.ChatComposer layout={open() ? "expanded" : "compact"}
      editor={<ui.Input label="Message" value={text()} onValueChange={text.set} />}
      queue={<ui.ChatComposerQueue title="Queue" count={1}><ui.ChatComposerQueueItem label="Inspect the component scope" /></ui.ChatComposerQueue>}
      startActions={<ui.Button label="Expand" onPress={() => open.set(!open())} />}
      endActions={<ui.Button label="Send" variant="primary" onPress={() => text.set("")} />} />,
    ThinkingBlock: () => <ui.ThinkingBlock label="Reasoning" streaming defaultExpanded><ui.FlowBody>The requested scope is the shared component library.</ui.FlowBody></ui.ThinkingBlock>,
    FlowGroup: () => <ui.FlowGroup {...group} expanded={open()} onExpandedChange={open.set}>{groupContent()}</ui.FlowGroup>,
    ExploreGroup: () => <ui.ExploreGroup {...group} expanded={open()} onExpandedChange={open.set}>{groupContent()}</ui.ExploreGroup>,
    ContextLoadGroup: () => <ui.ContextLoadGroup summary="Loaded project context" expanded={open()} onExpandedChange={open.set}>{groupContent()}</ui.ContextLoadGroup>,
    FlowChatRuntimeStatus: () => <ui.FlowChatRuntimeStatus label="Running" visible />,
    FlowChatTurnMetrics: () => <ui.FlowChatTurnMetrics label="Turn metrics" tokenValue="1.2k" tokenDescription="Tokens used" cacheHitRate={75}
      rateValue="42/s" rateDescription="Tokens per second" ttftValue="0.2 s" ttftDescription="Time to first token" speedLevel={3} />,
    CommandToolCard: () => <ui.CommandToolCard {...expanded} action="Run command" command="git status --short" outputLabel="Output"
      outputText=" M src/components/Button.tsx\n?? src/components/Card.tsx" footerItems={[{ label: "Exit code", value: "0" }]} />,
    ToolRelationRow: () => <ui.ToolRelationRow label="Coordinator → Reviewer" summary="Review request sent" onOpen={() => outcome.set("Reviewer opened")} />,
    ContextCompressionToolCard: () => <ui.ContextCompressionToolCard status="running" title="Compress context" processingText="Summarizing earlier messages" />,
    ControlHubToolCard: () => <ui.ControlHubToolCard {...expanded} action="Inspect tools" domain="meta" fields={fields} records={records} />,
    CronToolCard: () => <ui.CronToolCard {...expanded} action="Schedule review" summary="Every weekday" fields={[{ label: "Next run", value: "Monday 09:00" }]} />,
    DefaultToolCard: () => <ui.DefaultToolCard {...expanded} toolName="Custom tool" summary="Output received" inputLabel="Input"
      inputPreview='{"scope":"workspace"}' resultLabel="Result" resultPreview="Done" />,
    DirectoryListToolCard: () => <ui.DirectoryListToolCard {...expanded} action="List directory" summary="src" results={[{ key: "ui", title: "components/", icon: "directory" }]} />,
    FileDiffToolCard: () => <ui.FileDiffToolCard {...expanded} action="Show diff" path={path} changeSummary={fileChange} textPreview={diff} />,
    FileOperationToolCard: () => <ui.FileOperationToolCard {...expanded} actionLabel="Edit file" operation="edit" path={path} changeSummary={fileChange} textPreview={diff} />,
    GetToolSpecToolCard: () => <ui.GetToolSpecToolCard {...expanded} action="Get tool specification" summary="Workspace search" details="query: string" />,
    GitToolCard: () => <ui.GitToolCard {...expanded} action="Git" command="git diff --stat" stdout="1 file changed" />,
    GlobSearchToolCard: () => <ui.GlobSearchToolCard {...expanded} action="Find files" summary="**/*.tsx" results={[{ key: path, title: path, meta: "TSX" }]} />,
    GrepSearchToolCard: () => <ui.GrepSearchToolCard {...expanded} action="Search text" summary="Button" resultBlocks={[{ key: path, path,
      lines: [{ lineNumber: 3, kind: "match", text: "export function Button(props) {" }] }]} />,
    ListModelsToolCard: () => <ui.ListModelsToolCard {...expanded} action="List models" models={[{ key: "model", name: "Default", provider: "Workspace provider" }]} modelsLabel="Models" />,
    PageDeployToolCard: () => <ui.PageDeployToolCard {...expanded} action="Deploy page" subject="Component catalog" version="1" fields={fields} />,
    PagePublishToolCard: () => <ui.PagePublishToolCard {...expanded} action="Publish page" subject="Component catalog" version="1" fields={fields} />,
    ProminentToolCard: () => <ui.ProminentToolCard {...expanded} action="Generate catalog" summary="Component library"><ui.ToolCode>Catalog is ready</ui.ToolCode></ui.ProminentToolCard>,
    ReadFileToolCard: () => groupContent(),
    ReviewSummaryToolCard: () => <ui.ReviewSummaryToolCard {...expanded} title="Review summary" summary="All checks passed" changedFiles={[path]} filesLabel="Files" />,
    RunCodeToolCard: () => <ui.RunCodeToolCard {...expanded} action="Run script" summary="Check imports" programLabel="Program"
      program="verifyImports()" outputLabel="Output" output="No missing imports" />,
    SessionControlToolCard: () => <ui.SessionControlToolCard {...expanded} action="Open session" summary="Workspace review" sessions={[{ key: "s", id: "review", name: "Review" }]} />,
    SessionMessageToolCard: () => <ui.SessionMessageToolCard {...expanded} action="Send message" summary="Workspace review" messageLabel="Message"
      message="Please review the component catalog" fields={fields} />,
    SkillToolCard: () => <ui.SkillToolCard {...expanded} action="Open recipe" summary="Component check" details="Verify the shared component entry points." />,
    TerminalControlToolCard: () => <ui.TerminalControlToolCard {...expanded} action="Inspect terminal" summary="Workspace terminal" details="Terminal is ready" />,
    TodoToolCard: () => <ui.TodoToolCard {...expanded} title="Tasks" completedCount={1} totalCount={2} items={[
      { key: "read", content: "Read catalog", status: "completed" }, { key: "build", content: "Build library", status: "in_progress" }]} />,
    ViewImageToolCard: () => <ui.ViewImageToolCard {...completed} alt="Workspace illustration" previewLabel="Open image preview" source={previewSrc} />,
    WebFetchToolCard: () => <ui.WebFetchToolCard {...expanded} title="OpenBitFun" url="https://openbitfun.com" content="Workspace documentation" />,
    WebSearchToolCard: () => <ui.WebSearchToolCard {...expanded} action="Search web" summary="OpenBitFun design system"
      results={[{ key: "openbitfun", title: "OpenBitFun", url: "https://openbitfun.com", description: "Project home", icon: "link" }]} />,
  } as const;
}
