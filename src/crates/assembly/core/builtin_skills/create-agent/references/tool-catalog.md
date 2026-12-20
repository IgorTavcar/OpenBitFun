# Tool catalog for choosing agent capabilities

Use these tables to select tools for the user's tasks, then put their exact names in the agent's `tools` list.

## Inspect and search

| Tool name | Purpose |
| --- | --- |
| `LS` | List files and directories. |
| `Read` | Read file contents. |
| `Glob` | Find files by path or filename patterns. |
| `Grep` | Search workspace file contents using structured pattern matching. |

## File editing

| Tool name | Purpose |
| --- | --- |
| `Write` | Create or overwrite a file. |
| `Edit` | Make targeted changes to existing file contents. |
| `Delete` | Delete a file or directory. |
| `GenOfficeFile` | Create and incrementally edit Word (.docx), Excel (.xlsx), and PowerPoint (.pptx) files. |

## Command execution

| Tool name | Purpose |
| --- | --- |
| `ExecCommand` | Run a shell command in the session's workspace environment. |
| `WriteStdin` | Send input to or collect output from a running ExecCommand session. |
| `ExecControl` | Interrupt or terminate a running ExecCommand session. |

## Agents and skills

| Tool name | Purpose |
| --- | --- |
| `AgentSpawn` | Launch a fresh background agent of the specified `agent_type`. |
| `AgentFork` | Launch a background agent with a copy of the current conversation context. |
| `AgentSendInput` | Send an instruction to an existing agent. |
| `AgentWait` | Wait for selected background agent results. |
| `AgentList` | List direct child agents and their status. |
| `AgentControl` | Interrupt or delete agent subtrees recursively. |
| `ListModels` | List enabled OpenBitFun model configurations. |
| `FindSkill` | Search installed skills by keyword or list them before calling `Skill`. |
| `Skill` | Load a reusable skill's instructions by name or stable key. |

## Web access

| Tool name | Purpose |
| --- | --- |
| `WebSearch` | Search the web for current information and sources. |
| `WebFetch` | Fetch a URL's content as raw text, Markdown, or JSON. |

## Goal management

| Tool name | Purpose |
| --- | --- |
| `create_goal` | Start a new active goal for the current session. |
| `get_goal` | Read the current session's active goal. |
| `update_goal` | Mark the current session's goal complete or blocked. |

## Image understanding and generation

| Tool name | Purpose |
| --- | --- |
| `view_image` | Inspect an image file directly when the active model supports vision, or delegate to a vision model (with optional `prompt`) when it does not. |
| `generate_image` | Generate images from a text prompt using the configured image service. |

## Interaction

| Tool name | Purpose |
| --- | --- |
| `AskUserQuestion` | Ask the user focused follow-up questions during execution. |

## Computer use and automation

| Tool name | Purpose |
| --- | --- |
| `ComputerUse` | Inspect the screen and control desktop input. |
| `ControlHub` | Control built-in or external browsers and existing terminal sessions. |
| `MiniAppBrowser` | Open, observe, and operate running OpenBitFun MiniApps via bridge or DOM controls. |

## OpenBitFun customization

| Tool name | Purpose |
| --- | --- |
| `OpenBitFunControl` | Discover and control OpenBitFun features and settings. |

## MiniApp development and publishing

| Tool name | Purpose |
| --- | --- |
| `InitMiniApp` | Create a new MiniApp skeleton in the Toolbox. |
| `FinalizeMiniApp` | Finalize MiniApp file edits and refresh its open runtimes. |
| `PublishMiniApp` | Submit an installed MiniApp to the market for review. |

## Other

| Tool name | Purpose |
| --- | --- |
| `Cron` | Manage scheduled jobs and query current local/UTC time (`action: "get_time"`). |
| `DesktopCard` | Show glanceable cards (countdowns, checklists, metrics, charts, status) on the user's desktop outside the main window; desktop host only. |
| `Worktree` | List worktrees and manage isolated sessions, branches, and worktree removal. |
| `GetFileDiff` | Show a file's diff against its baseline snapshot or Git HEAD. |
| `ReviewPlatform` | Inspect and operate on hosted pull requests or merge requests. |
| `ListMCPResources` | List resources exposed by a connected MCP server. |
| `ReadMCPResource` | Read a connected MCP server's resource by URI. |
| `ListMCPPrompts` | List prompt templates exposed by a connected MCP server. |
| `GetMCPPrompt` | Fetch and render a named prompt template from a connected MCP server. |
| `ListWorkspaces` | Discover registered local, assistant, and remote workspace IDs on the runtime host without activating them. |
| `SessionControl` | Create or list sessions by workspace ID or caller-scoped absolute path; rename, cancel, or delete by session ID. |
| `SessionMessage` | Send a message to another agent session and receive its result asynchronously. |
| `SessionHistory` | Export an agent session transcript and index for targeted history reads. |
| `PortForward` | Forward a port from an SSH host to the user's machine. |
| `PageManage` | List, publish, update, delete, manage visibility, and deploy saved OpenBitFun Page versions. |
