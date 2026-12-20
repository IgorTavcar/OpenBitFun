//! Closed Agent-facing requests for the executing host's Fleet controller.
//!
//! Clear ownership model for AI agents:
//! - For THIS local device (`self`), use built-in local tools (`ExecCommand`,
//!   `Read`, `Write`, `Edit`, `Glob`, `Grep`, `SessionControl`) and
//!   `OpenBitFunControl` without `target`.
//! - For OpenBitFun settings, diagnostics, and features on an online peer
//!   (such as `feature.computer-use`, `feature.skills`, `setting.tools.mcp`),
//!   pass top-level `target` directly on `OpenBitFunControl`.
//! - Use `feature.fleet` for fleet-wide topology/Git/sessions/inbox queries
//!   (`navigator`, `device-detail`, `list-models`, `git-inspect`,
//!   `inspect-sessions`, `wait-session`, `inbox`, `inbox-action`, `manage-cron`)
//!   and direct operations on remote peer devices (`run-command`, `terminal`,
//!   `inspect-files`, `mutate-file`, `transfer-file`, `remote-session`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const FLEET_CONTROL_PROVIDER: &str = "fleet";
pub const FLEET_CONTROL_CAPABILITY: &str = "feature.fleet";
/// Largest message body sent to a session through Fleet control.
pub const MAX_FLEET_MESSAGE_BYTES: usize = 64 * 1024;
/// Largest shell command body sent to `feature.fleet:run-command` or `feature.fleet:terminal`.
pub const MAX_FLEET_COMMAND_BYTES: usize = 16 * 1024;
/// Largest inline UTF-8 text file written via `feature.fleet:mutate-file` (4 MiB; larger or binary files use `transfer-file`).
pub const MAX_FLEET_WRITE_FILE_BYTES: usize = 4 * 1024 * 1024;
/// Default wait timeout for `feature.fleet:wait-session` (seconds).
pub const DEFAULT_FLEET_WAIT_SECONDS: u64 = 60;
/// Maximum wait timeout for `feature.fleet:wait-session` (seconds).
pub const MAX_FLEET_WAIT_SECONDS: u64 = 300;
/// Default ceiling when pulling or pushing a file via `feature.fleet:transfer-file` (512 MiB).
pub const DEFAULT_FLEET_PULL_FILE_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// Hard ceiling for `feature.fleet:transfer-file` (2 GiB, streamed in bounded chunks).
pub const HARD_MAX_FLEET_PULL_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetInspectFileAction {
    Read,
    List,
    Search,
    Stat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetMutateFileAction {
    Write,
    Mkdir,
    Rename,
    Delete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetTransferDirection {
    Pull,
    Push,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetTerminalAction {
    List,
    Create,
    Execute,
    Write,
    Read,
    Signal,
    Close,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetInspectSessionAction {
    List,
    Read,
    Recent,
    Search,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetRemoteSessionAction {
    Create,
    Send,
    Cancel,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetWaitUntil {
    #[default]
    AllDone,
    AnyDone,
    AnyPrompt,
    StateChange,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FleetSessionTargetRef {
    #[serde(default)]
    pub target: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetPermissionReply {
    Once,
    Always,
    Reject,
}

impl FleetPermissionReply {
    pub fn wire(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Always => "always",
            Self::Reject => "reject",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetPromptRoute {
    #[default]
    Auto,
    Session,
    Dispatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetInboxActionKind {
    AnswerPrompt,
    MarkRead,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetCronAction {
    List,
    Create,
    Update,
    Delete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FleetControlRequest {
    /// Fleet topology: compact view of every device of the account (including this device),
    /// platform OS, readable capabilities, state, Link route, workspaces, and bounded recent sessions.
    Navigator {
        /// Optional device filter (`"self"`, `"local"`, `"all"`, device ID, `device:<id>`, or device name/alias).
        #[serde(default)]
        target: Option<String>,
        /// Include raw per-device `hostCapabilities` lists (omitted by default to keep payload compact).
        #[serde(default)]
        include_capabilities: bool,
        /// Max recent sessions included per workspace (0..=20, defaults to 3).
        #[serde(default)]
        max_sessions_per_workspace: Option<usize>,
    },
    /// Detailed runtime facts, active sessions, dispatch jobs, capabilities, and prompts for one device.
    DeviceDetail {
        /// Defaults to `"self"` (this device).
        #[serde(default)]
        target: Option<String>,
    },
    /// Account-wide chat model catalog across this device and all online peers.
    ListModels {
        /// Optional device selector whose session perspective ranks the catalog; defaults to `"self"`.
        #[serde(default)]
        target: Option<String>,
    },
    /// Inspect Git branch, tracking status, ahead/behind, dirty counts, and latest commits directly
    /// on `"self"`, a chosen online peer, or `"all"` online devices without spawning LLM sessions.
    GitInspect {
        /// `"self"` (default), `"all"`, or a specific device selector.
        #[serde(default)]
        target: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        /// Optional case-insensitive filter matching workspace name or rootPath (useful with `target: "all"`).
        #[serde(default)]
        workspace_name: Option<String>,
        #[serde(default)]
        include_branches: bool,
        #[serde(default)]
        include_diff: bool,
        #[serde(default)]
        max_commits: Option<usize>,
    },
    /// Run a one-shot non-PTY shell command directly on a remote online peer device (no LLM session spawned).
    /// For THIS device, use your built-in local `ExecCommand` tool instead.
    RunCommand {
        /// Required remote peer selector (deviceId, `device:<id>`, or exact device name).
        target: String,
        command: String,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        timeout_ms: Option<u64>,
    },
    /// Control persistent/interactive PTY terminals on a remote online peer device
    /// (`list`, `create`, `execute`, `write`, `read`, `signal`, `close`).
    /// Use `run-command` for simple one-shot commands; use built-in `ExecCommand` for THIS device.
    Terminal {
        /// Required remote peer selector (deviceId, `device:<id>`, or exact device name).
        target: String,
        action: FleetTerminalAction,
        #[serde(default)]
        terminal_id: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        command: Option<String>,
        #[serde(default)]
        data: Option<String>,
        #[serde(default)]
        signal: Option<String>,
        #[serde(default)]
        after_offset: Option<u64>,
        #[serde(default)]
        max_chars: Option<usize>,
        #[serde(default)]
        timeout_ms: Option<u64>,
        #[serde(default)]
        immediate: Option<bool>,
    },
    /// Read-only filesystem inspection on a remote online peer device (`read`, `list`, `search`, `stat`).
    /// For THIS device, use built-in `Read`/`Glob`/`Grep`/`LS`.
    InspectFiles {
        /// Required remote peer selector (deviceId, `device:<id>`, or exact device name).
        target: String,
        action: FleetInspectFileAction,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        pattern: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        start_line: Option<usize>,
        #[serde(default)]
        end_line: Option<usize>,
        #[serde(default)]
        max_chars: Option<usize>,
        #[serde(default)]
        offset: Option<usize>,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        search_content: bool,
        #[serde(default)]
        case_sensitive: bool,
        #[serde(default)]
        use_regex: bool,
        #[serde(default)]
        max_results: Option<usize>,
    },
    /// Direct filesystem writes and mutations on a remote online peer device (`write`, `mkdir`, `rename`, `delete`).
    /// For THIS device, use built-in `Write`/`Edit`/`DeleteFile`.
    MutateFile {
        /// Required remote peer selector (deviceId, `device:<id>`, or exact device name).
        target: String,
        action: FleetMutateFileAction,
        path: String,
        #[serde(default)]
        content: Option<String>,
        #[serde(default)]
        expected_hash: Option<String>,
        #[serde(default)]
        new_path: Option<String>,
        #[serde(default)]
        is_directory: bool,
        #[serde(default)]
        recursive: bool,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    /// Binary/large file transfer (streamed in bounded chunks up to 2 GiB with SHA-256 verification) between this host and a remote online peer (`pull` or `push`).
    TransferFile {
        /// Required remote peer selector (deviceId, `device:<id>`, or exact device name).
        target: String,
        direction: FleetTransferDirection,
        remote_path: String,
        local_path: String,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        overwrite: bool,
        #[serde(default)]
        expected_hash: Option<String>,
        #[serde(default)]
        max_bytes: Option<u64>,
    },
    /// Read-only session inspection across the fleet (`list`, `read`, `recent`, `search`).
    InspectSessions {
        action: FleetInspectSessionAction,
        #[serde(default)]
        target: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        tail_turn_count: Option<usize>,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        cursor: Option<String>,
    },
    /// Control an autonomous Agent session on a remote online peer (`create`, `send`, `cancel`).
    /// Last resort: prefer direct `run-command`, `inspect-files`, `mutate-file`, and `git-inspect` first;
    /// for THIS device, use `SessionControl`.
    RemoteSession {
        /// Required remote peer selector (deviceId, `device:<id>`, or exact device name).
        target: String,
        action: FleetRemoteSessionAction,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        session_name: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        agent_type: Option<String>,
        #[serde(default)]
        model_name: Option<String>,
        #[serde(default)]
        model_id: Option<String>,
        #[serde(default)]
        message: Option<String>,
        #[serde(default)]
        wait_seconds: Option<u64>,
    },
    /// Block until one or more sessions on any devices finish their active turn, pause on a prompt, or reach `timeoutSeconds`.
    WaitSession {
        /// Shorthand target when waiting on a single session.
        #[serde(default)]
        target: Option<String>,
        /// Shorthand sessionId when waiting on a single session.
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        /// Multiple sessions to watch in parallel across devices.
        #[serde(default)]
        sessions: Vec<FleetSessionTargetRef>,
        #[serde(default)]
        until: FleetWaitUntil,
        #[serde(default)]
        timeout_seconds: Option<u64>,
        #[serde(default)]
        tail_turn_count: Option<usize>,
    },
    /// Cross-device Fleet Inbox: pending permission prompts, user questions, blocked runs,
    /// and unread Done/Failed notifications across devices.
    Inbox {
        /// Optional device filter (`"all"` default, `"self"`, or a device selector).
        #[serde(default)]
        target: Option<String>,
        /// Return only pending permission prompts and user questions.
        #[serde(default)]
        prompts_only: bool,
    },
    /// Act on the Fleet Inbox: answer a pending permission prompt/user question (`answer_prompt`)
    /// or mark Done/Failed notifications read (`mark_read`).
    InboxAction {
        action: FleetInboxActionKind,
        #[serde(default)]
        target: Option<String>,
        #[serde(default)]
        request_id: Option<String>,
        #[serde(default)]
        route: FleetPromptRoute,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        job_id: Option<String>,
        #[serde(default)]
        reply: Option<FleetPermissionReply>,
        #[serde(default)]
        feedback: Option<String>,
        #[serde(default)]
        answers: Option<Value>,
        #[serde(default)]
        revision: Option<u64>,
    },
    /// Manage scheduled Cron jobs on a specified device (`"self"` or an always-on peer).
    ManageCron {
        /// Explicit target device selector (`"self"`, device ID, `device:<id>`, or exact device name).
        target: String,
        action: FleetCronAction,
        #[serde(default)]
        job_id: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        schedule: Option<Value>,
        #[serde(default)]
        payload: Option<Value>,
        #[serde(default)]
        enabled: Option<bool>,
    },
}

fn require_non_empty(value: &str, label: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{label} cannot be empty"));
    }
    Ok(())
}

impl FleetControlRequest {
    pub const ALL_OPERATIONS: &[&str] = &[
        "navigator",
        "device-detail",
        "list-models",
        "git-inspect",
        "run-command",
        "terminal",
        "inspect-files",
        "mutate-file",
        "transfer-file",
        "inspect-sessions",
        "remote-session",
        "wait-session",
        "inbox",
        "inbox-action",
        "manage-cron",
    ];

    pub fn from_operation(operation: &str, arguments: Option<&Value>) -> Result<Self, String> {
        let mut arguments = arguments.cloned().unwrap_or_else(|| serde_json::json!({}));
        let object = arguments
            .as_object_mut()
            .ok_or("Fleet control arguments must be an object")?;
        if object.contains_key("operation") {
            return Err(
                "Fleet control operation must be supplied by the registered handler".into(),
            );
        }
        object.insert("operation".into(), Value::String(operation.into()));
        let parsed: Self = serde_json::from_value(arguments)
            .map_err(|error| format!("Invalid Fleet control operation or arguments: {error}"))?;
        parsed.validate()?;
        Ok(parsed)
    }

    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Navigator {
                max_sessions_per_workspace,
                ..
            } => {
                if let Some(max) = max_sessions_per_workspace {
                    if *max > 20 {
                        return Err("maxSessionsPerWorkspace must be between 0 and 20".into());
                    }
                }
            }
            Self::GitInspect { max_commits, .. } => {
                if let Some(max) = max_commits {
                    if *max == 0 || *max > 20 {
                        return Err("maxCommits must be between 1 and 20".into());
                    }
                }
            }
            Self::RunCommand {
                target,
                command,
                timeout_ms,
                ..
            } => {
                require_non_empty(target, "run-command target")?;
                if command.trim().is_empty() {
                    return Err("run-command requires a non-empty command".into());
                }
                if command.len() > MAX_FLEET_COMMAND_BYTES {
                    return Err(format!(
                        "command exceeds the {MAX_FLEET_COMMAND_BYTES} byte limit"
                    ));
                }
                if let Some(ms) = timeout_ms {
                    if *ms < 1000 || *ms > 300_000 {
                        return Err("timeoutMs must be between 1000 and 300000".into());
                    }
                }
            }
            Self::Terminal {
                target,
                action,
                terminal_id,
                command,
                data,
                signal,
                max_chars,
                timeout_ms,
                ..
            } => {
                require_non_empty(target, "terminal target")?;
                if let Some(max) = max_chars {
                    if *max == 0 || *max > 131_072 {
                        return Err("maxChars must be between 1 and 131072".into());
                    }
                }
                if let Some(ms) = timeout_ms {
                    if *ms < 1000 || *ms > 300_000 {
                        return Err("timeoutMs must be between 1000 and 300000".into());
                    }
                }
                let has_tid = terminal_id.as_deref().is_some_and(|v| !v.trim().is_empty());
                match action {
                    FleetTerminalAction::List | FleetTerminalAction::Create => {}
                    FleetTerminalAction::Execute => {
                        if !has_tid {
                            return Err("terminal action=execute requires terminalId".into());
                        }
                        let Some(cmd) = command.as_deref().filter(|v| !v.trim().is_empty()) else {
                            return Err(
                                "terminal action=execute requires a non-empty command".into()
                            );
                        };
                        if cmd.len() > MAX_FLEET_COMMAND_BYTES {
                            return Err(format!(
                                "command exceeds the {MAX_FLEET_COMMAND_BYTES} byte limit"
                            ));
                        }
                    }
                    FleetTerminalAction::Write => {
                        if !has_tid {
                            return Err("terminal action=write requires terminalId".into());
                        }
                        let Some(raw) = data.as_deref().filter(|v| !v.is_empty()) else {
                            return Err("terminal action=write requires non-empty data".into());
                        };
                        if raw.len() > MAX_FLEET_COMMAND_BYTES {
                            return Err(format!(
                                "data exceeds the {MAX_FLEET_COMMAND_BYTES} byte limit"
                            ));
                        }
                    }
                    FleetTerminalAction::Read | FleetTerminalAction::Close => {
                        if !has_tid {
                            return Err("terminal read/close requires terminalId".into());
                        }
                    }
                    FleetTerminalAction::Signal => {
                        if !has_tid {
                            return Err("terminal action=signal requires terminalId".into());
                        }
                        if signal.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err(
                                "terminal action=signal requires signal (e.g. SIGINT)".into()
                            );
                        }
                    }
                }
            }
            Self::InspectFiles {
                target,
                action,
                path,
                pattern,
                start_line,
                end_line,
                max_chars,
                limit,
                max_results,
                ..
            } => {
                require_non_empty(target, "inspect-files target")?;
                match action {
                    FleetInspectFileAction::Read => {
                        if path.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("inspect-files action=read requires path".into());
                        }
                        if let (Some(s), Some(e)) = (start_line, end_line) {
                            if *s == 0 || *e < *s {
                                return Err("startLine must be >= 1 and <= endLine".into());
                            }
                        } else if start_line.is_some_and(|s| s == 0)
                            || end_line.is_some_and(|e| e == 0)
                        {
                            return Err("startLine and endLine must be >= 1".into());
                        }
                        if let Some(max) = max_chars {
                            if *max == 0 || *max > 131_072 {
                                return Err("maxChars must be between 1 and 131072".into());
                            }
                        }
                    }
                    FleetInspectFileAction::List => {
                        if let Some(limit) = limit {
                            if *limit == 0 || *limit > 200 {
                                return Err("limit must be between 1 and 200".into());
                            }
                        }
                    }
                    FleetInspectFileAction::Search => {
                        if pattern.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("inspect-files action=search requires pattern".into());
                        }
                        if let Some(max) = max_results {
                            if *max == 0 || *max > 100 {
                                return Err("maxResults must be between 1 and 100".into());
                            }
                        }
                    }
                    FleetInspectFileAction::Stat => {
                        if path.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("inspect-files action=stat requires path".into());
                        }
                    }
                }
            }
            Self::MutateFile {
                target,
                action,
                path,
                content,
                new_path,
                ..
            } => {
                require_non_empty(target, "mutate-file target")?;
                if path.trim().is_empty() {
                    return Err("mutate-file requires a non-empty path".into());
                }
                match action {
                    FleetMutateFileAction::Write => {
                        let Some(body) = content.as_deref() else {
                            return Err("mutate-file action=write requires content".into());
                        };
                        if body.len() > MAX_FLEET_WRITE_FILE_BYTES {
                            return Err(format!(
                                "content exceeds the {MAX_FLEET_WRITE_FILE_BYTES} byte limit; use transfer-file(direction='push') for large or binary files"
                            ));
                        }
                    }
                    FleetMutateFileAction::Rename => {
                        if new_path.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("mutate-file action=rename requires newPath".into());
                        }
                    }
                    FleetMutateFileAction::Mkdir | FleetMutateFileAction::Delete => {}
                }
            }
            Self::TransferFile {
                target,
                remote_path,
                local_path,
                max_bytes,
                ..
            } => {
                require_non_empty(target, "transfer-file target")?;
                if remote_path.trim().is_empty() || local_path.trim().is_empty() {
                    return Err("transfer-file requires non-empty remotePath and localPath".into());
                }
                if let Some(limit) = max_bytes {
                    if *limit == 0 || *limit > HARD_MAX_FLEET_PULL_FILE_BYTES {
                        return Err(format!(
                            "maxBytes must be between 1 and {HARD_MAX_FLEET_PULL_FILE_BYTES}"
                        ));
                    }
                }
            }
            Self::InspectSessions {
                action,
                workspace_id,
                workspace_path,
                session_id,
                query,
                tail_turn_count,
                limit,
                ..
            } => match action {
                FleetInspectSessionAction::List => {
                    if workspace_id.as_deref().is_none_or(|v| v.trim().is_empty())
                        && workspace_path
                            .as_deref()
                            .is_none_or(|v| v.trim().is_empty())
                    {
                        return Err(
                            "inspect-sessions action=list requires workspaceId or workspacePath"
                                .into(),
                        );
                    }
                    if let Some(limit) = limit {
                        if *limit == 0 || *limit > 100 {
                            return Err("limit must be between 1 and 100".into());
                        }
                    }
                }
                FleetInspectSessionAction::Read => {
                    if session_id.as_deref().is_none_or(|v| v.trim().is_empty()) {
                        return Err("inspect-sessions action=read requires sessionId".into());
                    }
                    if let Some(count) = tail_turn_count {
                        if *count == 0 || *count > 16 {
                            return Err("tailTurnCount must be between 1 and 16".into());
                        }
                    }
                }
                FleetInspectSessionAction::Recent => {
                    if let Some(limit) = limit {
                        if *limit == 0 || *limit > 100 {
                            return Err("limit must be between 1 and 100".into());
                        }
                    }
                }
                FleetInspectSessionAction::Search => {
                    if query.as_deref().is_none_or(|v| v.trim().is_empty()) {
                        return Err("inspect-sessions action=search requires query".into());
                    }
                    if let Some(limit) = limit {
                        if *limit == 0 || *limit > 100 {
                            return Err("limit must be between 1 and 100".into());
                        }
                    }
                }
            },
            Self::RemoteSession {
                target,
                action,
                session_id,
                session_name,
                workspace_id,
                workspace_path,
                message,
                wait_seconds,
                ..
            } => {
                require_non_empty(target, "remote-session target")?;
                match action {
                    FleetRemoteSessionAction::Create => {
                        if session_name.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("remote-session action=create requires sessionName".into());
                        }
                        if workspace_id.as_deref().is_none_or(|v| v.trim().is_empty())
                            && workspace_path
                                .as_deref()
                                .is_none_or(|v| v.trim().is_empty())
                        {
                            return Err(
                                "remote-session action=create requires workspaceId or workspacePath"
                                    .into(),
                            );
                        }
                        if let Some(msg) = message {
                            if msg.trim().is_empty() {
                                return Err("message cannot be empty when provided".into());
                            }
                            if msg.len() > MAX_FLEET_MESSAGE_BYTES {
                                return Err(format!(
                                    "message exceeds the {MAX_FLEET_MESSAGE_BYTES} byte limit"
                                ));
                            }
                        }
                        if let Some(secs) = wait_seconds {
                            if message.is_none() {
                                return Err(
                                    "waitSeconds requires message on remote-session create".into(),
                                );
                            }
                            if *secs == 0 || *secs > 180 {
                                return Err("waitSeconds must be between 1 and 180".into());
                            }
                        }
                    }
                    FleetRemoteSessionAction::Send => {
                        if session_id.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("remote-session action=send requires sessionId".into());
                        }
                        let Some(msg) = message.as_deref().filter(|v| !v.trim().is_empty()) else {
                            return Err("remote-session action=send requires message".into());
                        };
                        if msg.len() > MAX_FLEET_MESSAGE_BYTES {
                            return Err(format!(
                                "message exceeds the {MAX_FLEET_MESSAGE_BYTES} byte limit"
                            ));
                        }
                        if let Some(secs) = wait_seconds {
                            if *secs == 0 || *secs > 180 {
                                return Err("waitSeconds must be between 1 and 180".into());
                            }
                        }
                    }
                    FleetRemoteSessionAction::Cancel => {
                        if session_id.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("remote-session action=cancel requires sessionId".into());
                        }
                    }
                }
            }
            Self::WaitSession {
                session_id,
                sessions,
                timeout_seconds,
                tail_turn_count,
                ..
            } => {
                let has_single = session_id.as_deref().is_some_and(|v| !v.trim().is_empty());
                if !has_single && sessions.is_empty() {
                    return Err(
                        "wait-session requires sessionId or a non-empty sessions array".into(),
                    );
                }
                if sessions.iter().any(|s| s.session_id.trim().is_empty()) {
                    return Err("every entry in sessions requires a non-empty sessionId".into());
                }
                if sessions.len() > 16 {
                    return Err("sessions may contain at most 16 entries".into());
                }
                if let Some(secs) = timeout_seconds {
                    if *secs == 0 || *secs > MAX_FLEET_WAIT_SECONDS {
                        return Err(format!(
                            "timeoutSeconds must be between 1 and {MAX_FLEET_WAIT_SECONDS}"
                        ));
                    }
                }
                if let Some(count) = tail_turn_count {
                    if *count == 0 || *count > 16 {
                        return Err("tailTurnCount must be between 1 and 16".into());
                    }
                }
            }
            Self::InboxAction {
                action,
                request_id,
                route,
                job_id,
                reply,
                answers,
                revision,
                ..
            } => match action {
                FleetInboxActionKind::AnswerPrompt => {
                    if request_id.as_deref().is_none_or(|v| v.trim().is_empty()) {
                        return Err("inbox-action action=answer_prompt requires requestId".into());
                    }
                    if reply.is_some() == answers.is_some() {
                        return Err(
                            "inbox-action action=answer_prompt requires exactly one of reply (permissions) or answers (questions)"
                                .into(),
                        );
                    }
                    if matches!(route, FleetPromptRoute::Dispatch)
                        && job_id.as_deref().is_none_or(|v| v.trim().is_empty())
                    {
                        return Err("dispatch route requires jobId".into());
                    }
                }
                FleetInboxActionKind::MarkRead => {
                    if revision.is_none() {
                        return Err("inbox-action action=mark_read requires revision".into());
                    }
                }
            },
            Self::ManageCron {
                target,
                action,
                job_id,
                name,
                schedule,
                payload,
                ..
            } => {
                require_non_empty(target, "manage-cron target")?;
                match action {
                    FleetCronAction::List => {}
                    FleetCronAction::Create => {
                        if name.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("manage-cron action=create requires name".into());
                        }
                        if schedule.is_none() || payload.is_none() {
                            return Err(
                                "manage-cron action=create requires schedule and payload objects"
                                    .into(),
                            );
                        }
                    }
                    FleetCronAction::Update | FleetCronAction::Delete => {
                        if job_id.as_deref().is_none_or(|v| v.trim().is_empty()) {
                            return Err("manage-cron update/delete requires jobId".into());
                        }
                    }
                }
            }
            Self::DeviceDetail { .. } | Self::ListModels { .. } | Self::Inbox { .. } => {}
        }
        Ok(())
    }

    pub fn operation_id(&self) -> &'static str {
        match self {
            Self::Navigator { .. } => "navigator",
            Self::DeviceDetail { .. } => "device-detail",
            Self::ListModels { .. } => "list-models",
            Self::GitInspect { .. } => "git-inspect",
            Self::RunCommand { .. } => "run-command",
            Self::Terminal { .. } => "terminal",
            Self::InspectFiles { .. } => "inspect-files",
            Self::MutateFile { .. } => "mutate-file",
            Self::TransferFile { .. } => "transfer-file",
            Self::InspectSessions { .. } => "inspect-sessions",
            Self::RemoteSession { .. } => "remote-session",
            Self::WaitSession { .. } => "wait-session",
            Self::Inbox { .. } => "inbox",
            Self::InboxAction { .. } => "inbox-action",
            Self::ManageCron { .. } => "manage-cron",
        }
    }

    pub fn is_readonly(&self) -> bool {
        matches!(
            self,
            Self::Navigator { .. }
                | Self::DeviceDetail { .. }
                | Self::ListModels { .. }
                | Self::GitInspect { .. }
                | Self::InspectFiles { .. }
                | Self::InspectSessions { .. }
                | Self::WaitSession { .. }
                | Self::Inbox { .. }
        )
    }

    /// A detached dispatch worker runs unattended and may inspect fleet state,
    /// but must not spawn or drive new sessions or mutate other hosts.
    pub fn ensure_allowed_in_dispatch_worker(&self) -> Result<(), String> {
        if self.is_readonly() {
            Ok(())
        } else {
            Err(format!(
                "fleet_nested_mutation_unsupported: A detached dispatch worker cannot execute mutating fleet operation '{}'; report the follow-up in the job result instead",
                self.operation_id()
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fleet_control_parses_and_validates_closed_requests() {
        let nav = FleetControlRequest::from_operation("navigator", None).unwrap();
        assert!(nav.is_readonly());
        assert!(nav.ensure_allowed_in_dispatch_worker().is_ok());

        let inbox = FleetControlRequest::from_operation("inbox", None).unwrap();
        assert!(inbox.is_readonly());

        let stat = FleetControlRequest::from_operation(
            "inspect-files",
            Some(&json!({"target": "MacBookPro", "action": "stat", "path": "Cargo.toml"})),
        )
        .unwrap();
        assert!(stat.is_readonly());

        let search = FleetControlRequest::from_operation(
            "inspect-sessions",
            Some(&json!({"action": "search", "target": "all", "query": "OOM crash", "limit": 20})),
        )
        .unwrap();
        assert!(search.is_readonly());

        let cron = FleetControlRequest::from_operation(
            "manage-cron",
            Some(&json!({"target": "linux-box", "action": "list"})),
        )
        .unwrap();
        assert!(!cron.is_readonly());
        assert!(cron.ensure_allowed_in_dispatch_worker().is_err());

        for (op, args) in [
            ("run-command", json!({"command": "pwd"})),
            ("terminal", json!({"action": "list"})),
            ("inspect-files", json!({"action": "list"})),
            (
                "mutate-file",
                json!({"target": "Win", "action": "write", "path": "a.txt"}),
            ),
            (
                "transfer-file",
                json!({"target": "Win", "direction": "pull", "remotePath": "a", "localPath": ""}),
            ),
            ("inspect-sessions", json!({"action": "list"})),
            (
                "inspect-sessions",
                json!({"action": "read", "sessionId": "s", "tailTurnCount": 99}),
            ),
            (
                "inspect-sessions",
                json!({"action": "search", "query": "  "}),
            ),
            (
                "remote-session",
                json!({"target": "Win", "action": "create", "sessionName": "x"}),
            ),
            (
                "remote-session",
                json!({"target": "Win", "action": "send", "sessionId": "s", "message": "   "}),
            ),
            (
                "inbox-action",
                json!({"action": "answer_prompt", "requestId": "r1"}),
            ),
            (
                "inbox-action",
                json!({"action": "answer_prompt", "requestId": "r1", "route": "dispatch", "reply": "once"}),
            ),
            ("inbox-action", json!({"action": "mark_read"})),
            (
                "manage-cron",
                json!({"target": "Win", "action": "create", "name": "x"}),
            ),
            ("manage-cron", json!({"target": "Win", "action": "delete"})),
            (
                "invoke-control",
                json!({"action": "get", "capabilityId": "feature.git"}),
            ),
            ("navigator", json!({"unknown": 1})),
        ] {
            assert!(
                FleetControlRequest::from_operation(op, Some(&args)).is_err(),
                "{op} {args}"
            );
        }
    }

    #[test]
    fn fleet_controls_declare_risk_host_paths_and_cli_availability() {
        use crate::product_control::*;
        let registry = ProductControlRegistry::global();
        let capability = FLEET_CONTROL_CAPABILITY;
        for (operation, risk) in [
            ("navigator", ProductControlRisk::Read),
            ("device-detail", ProductControlRisk::Read),
            ("list-models", ProductControlRisk::Read),
            ("git-inspect", ProductControlRisk::Read),
            ("inspect-files", ProductControlRisk::Read),
            ("inspect-sessions", ProductControlRisk::Read),
            ("wait-session", ProductControlRisk::Read),
            ("inbox", ProductControlRisk::Read),
            ("mutate-file", ProductControlRisk::Write),
            ("transfer-file", ProductControlRisk::Write),
            ("run-command", ProductControlRisk::Execute),
            ("terminal", ProductControlRisk::Execute),
            ("remote-session", ProductControlRisk::Execute),
            ("inbox-action", ProductControlRisk::Execute),
            ("manage-cron", ProductControlRisk::Execute),
        ] {
            assert_eq!(
                registry.operation(capability, operation).unwrap().risk,
                risk,
                "{operation}"
            );
            let definition = registry
                .definition(&format!("{capability}:operation:{operation}"))
                .unwrap();
            assert!(
                definition.availability[&ProductControlDeliveryProfile::Desktop].available,
                "{operation}"
            );
            assert!(
                definition.availability[&ProductControlDeliveryProfile::Cli].available,
                "{operation}"
            );
            assert_eq!(
                definition.availability[&ProductControlDeliveryProfile::DetachedDispatch].available,
                risk == ProductControlRisk::Read,
                "{operation}"
            );
        }
        let transfer = registry.operation(capability, "transfer-file").unwrap();
        let transfer_args = json!({
            "target": "Win",
            "direction": "pull",
            "remotePath": "/peer/a.bin",
            "localPath": "/host/a.bin"
        });
        validate_operation_arguments(&transfer.input_schema, Some(&transfer_args)).unwrap();
        assert!(validate_operation_argument_scopes(transfer, Some(&transfer_args), true).is_err());
    }
}
