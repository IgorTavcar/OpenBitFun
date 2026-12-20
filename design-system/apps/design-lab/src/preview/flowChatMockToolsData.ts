import { toolPresentationRegistry, type ToolNameForOwner } from '@openbitfun/flow-chat-presentation/registry';

export const toolGroups = ['files', 'execution', 'web', 'collaboration'] as const;
type ToolGroup = typeof toolGroups[number];
export type MockToolScope = 'all' | ToolGroup;

// Only grouping is Lab-owned. Names and component bindings come from production.
const groupForTool = {
  get_goal: 'collaboration', create_goal: 'collaboration', update_goal: 'collaboration', AgentList: 'collaboration',
  SessionHistory: 'collaboration', analyze_image: 'files', generate_image: 'files', GetTime: 'execution',
  ListMCPResources: 'execution', ReadMCPResource: 'execution', ListMCPPrompts: 'execution', GetMCPPrompt: 'execution',
  Worktree: 'files', PortForward: 'execution', ReviewPlatform: 'collaboration', FrontendWorkbench: 'web',
  FinalizeMiniApp: 'web', PublishMiniApp: 'web', Playbook: 'execution',
  DesktopCard: 'collaboration',
  Read: 'files', Write: 'files', Edit: 'files', Delete: 'files', Grep: 'files', Glob: 'files', LS: 'files',
  GetFileDiff: 'files', view_image: 'files',
  ListModels: 'execution', ControlHub: 'web',
  RunCode: 'execution', ExecCommand: 'execution', WriteStdin: 'execution', ExecControl: 'execution', Cron: 'execution', GetToolSpec: 'execution', Skill: 'execution',
  WebSearch: 'web', WebFetch: 'web', PageDeploy: 'web', PagePublish: 'web', PageManage: 'web',
  AgentSpawn: 'collaboration', AgentSendInput: 'collaboration', AgentWait: 'collaboration', TodoWrite: 'collaboration',
  ContextCompression: 'collaboration', ReviewSessionSummary: 'collaboration', SessionControl: 'collaboration', SessionMessage: 'collaboration', AgentFork: 'collaboration',
} as const satisfies Record<ToolNameForOwner<'standard'>, ToolGroup>;

export const mockToolCoverage = Object.entries(toolPresentationRegistry)
  .flatMap(([name, entry]) => {
    if (entry.owner !== 'standard') return [];
    const tool = name as ToolNameForOwner<'standard'>;
    return [{ tool, component: entry.component, group: groupForTool[tool] }];
  });
