use super::active_sessions::{
    kill_local_exec_session, register_active_local_exec_session,
    unregister_active_local_exec_session, InFlightLocalExecGuard, InFlightLocalExecHandle,
};
use super::background_command_output::{
    background_command_output_capture, BackgroundCommandOutputStatus,
    StartBackgroundCommandOutputCapture,
};
use super::completion::{exec_command_local_completion, exec_command_remote_completion};
use super::env_snapshot::{remote_env_snapshot_for, RemoteEnvSnapshot};
use super::local_shell::{
    resolve_local_exec_shell, resolve_local_exec_shell_for_preflight, ResolvedLocalExecShell,
};
use super::progress::ExecOutputProgressBridge;
use super::self_kill_guard::{check_self_kill_command, HostProcessIdentity};
use super::shell_kind::{exec_command_shell_kind, terminal_shell_type};
use crate::agentic::tools::framework::{
    PermissionIntent, Tool, ToolResult, ToolUseContext, ValidationResult,
};
use crate::infrastructure::events::event_system::{
    get_global_event_system, BackendEvent::BackgroundCommandLifecycle,
};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use crate::util::types::event::BackgroundCommandLifecycleInfo;
use async_trait::async_trait;
use openbitfun_runtime_ports::{
    RemoteExecCommandRequest, RemoteExecOneShotCommandRequest, RemoteExecPort,
    RemoteExecProcessLifecycleEvent, RemoteExecProcessLifecycleStatus, TerminalExecCommandRequest,
    TerminalExecProcessLifecycleEvent, TerminalExecProcessLifecycleStatus, TerminalPort,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use terminal_core::ShellType;
use tokio::sync::{mpsc, Mutex};
use tool_runtime::exec_command::{
    exec_command_argv_for_shell, exec_command_background_output_status,
    exec_command_lifecycle_background_output_status, exec_command_lifecycle_status_name,
    exec_command_noninteractive_env, exec_command_pipeline_failure_policy,
    exec_command_result_value, exec_command_run_input_from_input,
    exec_command_run_input_validation_message, exec_command_shell_escape,
    exec_command_shell_invocation_for_model, fallback_remote_exec_shell,
    parse_remote_exec_shell_probe_output, remote_exec_login_shell_command,
    remote_exec_non_tty_control_wrapper, remote_exec_shell_login_args,
    remote_exec_shell_probe_command, render_exec_command_response_for_assistant,
    ExecCommandLifecycleStatus, ExecCommandResultData, ExecCommandResultFields,
    ExecCommandShellMetadata, REMOTE_EXEC_SHELL_PROBE_TIMEOUT_MS,
};

#[derive(Debug, Clone)]
struct RemoteShell {
    path: String,
    shell_type: ShellType,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExecCommandShellPromptInfo {
    pub display_name: String,
    pub shell_type: String,
    pub path: String,
    pub invocation: String,
}

#[derive(Clone)]
enum PreparedShell {
    Local(ResolvedLocalExecShell),
    Remote(RemoteShell),
}

pub struct ExecCommandTool {
    // Invocation-owned selections only, never cached permission decisions.
    // The pipeline releases original/re-written plans on completion or cancellation.
    prepared_shells: Mutex<HashMap<String, PreparedShell>>,
    #[cfg(test)]
    pub(crate) guard_fixture_state:
        Option<crate::agentic::execution::edit_constraint_guard::EditConstraintState>,
    #[cfg(test)]
    pub(crate) self_kill_host_fixture: Option<HostProcessIdentity>,
}

impl Default for ExecCommandTool {
    fn default() -> Self {
        Self::new()
    }
}

impl ExecCommandTool {
    pub fn new() -> Self {
        Self {
            prepared_shells: Mutex::new(HashMap::new()),
            #[cfg(test)]
            guard_fixture_state: None,
            #[cfg(test)]
            self_kill_host_fixture: None,
        }
    }

    fn host_process_identity(&self) -> HostProcessIdentity {
        #[cfg(test)]
        if let Some(fixture) = &self.self_kill_host_fixture {
            return fixture.clone();
        }
        HostProcessIdentity::current()
    }

    fn check_local_self_kill(&self, input: &Value) -> Option<ValidationResult> {
        let parsed = exec_command_run_input_from_input(input)?;
        let host = self.host_process_identity();
        let violation = check_self_kill_command(parsed.cmd, &host)?;
        let meta = json!({
            "blocks_input_rewrite": true,
            "executed": false,
            "failure_kind": "self_kill_guard",
            "command": violation.command,
            "match_target": violation.match_target,
        });
        Some(ValidationResult {
            result: false,
            message: Some(violation.format_rejection_message(&host)),
            error_code: Some(403),
            meta: Some(meta),
        })
    }

    fn context_rejection(decision: &str, reason: &str) -> ValidationResult {
        let meta = json!({"blocks_input_rewrite":true,"executed":false,"failure_kind":"edit_constraint_guard","guard_decision":decision,"analysis_status":"unsupported","reason":reason});
        ValidationResult {
            result: false,
            message: Some(format!(
                "Command was not executed: {reason}.\nShell guard details: {meta}"
            )),
            error_code: Some(403),
            meta: Some(meta),
        }
    }

    fn plan_scope(context: &ToolUseContext) -> String {
        crate::agentic::execution::edit_constraint_guard::message_sha256(&format!(
            "{:?}|{:?}|{:?}|{:?}|{:?}",
            context.tool_call_id,
            context.session_id,
            context.dialog_turn_id,
            context.workspace,
            context.remote_exec_port().map(Arc::as_ptr)
        ))
    }

    fn plan_key(input: &Value, context: &ToolUseContext) -> String {
        format!(
            "{}:{}",
            Self::plan_scope(context),
            crate::agentic::execution::edit_constraint_guard::message_sha256(&input.to_string())
        )
    }

    async fn prepare_shell(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<PreparedShell> {
        let key = Self::plan_key(input, context);
        let mut plans = self.prepared_shells.lock().await;
        if let Some(shell) = plans.get(&key) {
            return Ok(shell.clone());
        }
        let shell = if context.is_remote() {
            let connection = context
                .workspace
                .as_ref()
                .and_then(|w| w.connection_id())
                .ok_or_else(|| {
                    OpenBitFunError::tool("remote connection id is required for ExecCommand")
                })?;
            let port = context.remote_exec_port().ok_or_else(|| {
                OpenBitFunError::tool("remote exec runtime service is required for ExecCommand")
            })?;
            PreparedShell::Remote(Self::resolve_remote_shell(port, connection).await)
        } else {
            PreparedShell::Local(resolve_local_exec_shell_for_preflight().await)
        };
        plans.insert(key, shell.clone());
        Ok(shell)
    }

    async fn guard_prepared(
        &self,
        input: &Value,
        context: &ToolUseContext,
        shell: &PreparedShell,
    ) -> Option<ValidationResult> {
        let parsed = exec_command_run_input_from_input(input)?;
        let (kind, workdir) = match shell {
            PreparedShell::Local(shell) => (
                shell.shell_type.to_string(),
                Self::resolve_workdir(input, context).map(|p| p.to_string_lossy().into_owned()),
            ),
            PreparedShell::Remote(shell) => (
                shell.shell_type.to_string(),
                Self::resolve_remote_workdir(input, context),
            ),
        };
        let workdir = match workdir {
            Ok(path) => path,
            Err(_) => {
                return Some(Self::context_rejection(
                    "deny_workdir",
                    "effective workdir is outside the supported execution context",
                ))
            }
        };
        #[cfg(test)]
        if let Some(state) = &self.guard_fixture_state {
            return crate::agentic::execution::edit_constraint_guard::check_shell_with_state(
                context, parsed.cmd, &kind, &workdir, state,
            )
            .await;
        }
        crate::agentic::execution::edit_constraint_guard::check_exec_command(
            context, parsed.cmd, &kind, &workdir,
        )
        .await
    }

    async fn take_prepared_shell(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<PreparedShell> {
        let shell = self.prepare_shell(input, context).await?;
        self.prepared_shells
            .lock()
            .await
            .remove(&Self::plan_key(input, context));
        // Recheck with the exact selection about to be used, including changes
        // in constraints while a permission dialog was open.
        if let Some(rejection) = self.guard_prepared(input, context, &shell).await {
            return Err(OpenBitFunError::Validation(
                rejection.message.unwrap_or_default(),
            ));
        }
        Ok(shell)
    }

    pub(crate) async fn local_shell_prompt_info() -> ExecCommandShellPromptInfo {
        let shell = resolve_local_exec_shell().await;
        ExecCommandShellPromptInfo {
            display_name: shell.display_name,
            shell_type: shell.shell_type.to_string(),
            path: shell.path.to_string_lossy().to_string(),
            invocation: Self::shell_invocation_for_model(&shell.path, &shell.shell_type),
        }
    }

    async fn description_for_context(context: Option<&ToolUseContext>) -> OpenBitFunResult<String> {
        let mut description = Self::new().description().await?;
        if context.map(ToolUseContext::is_remote).unwrap_or(false) {
            description = format!(
                r#"**Remote workspace:** Commands run on the **SSH server** in the remote user's default POSIX shell, invoked as `<shell> -lc <cmd>`. Use **Unix** syntax and POSIX paths — not PowerShell, `cmd.exe`, or Windows paths.

{description}"#
            );
        }
        Ok(description)
    }

    fn command_env() -> HashMap<String, String> {
        let environment = exec_command_noninteractive_env();
        // The terminal executor applies this map on top of the host
        // environment, which a Linux GUI or `.desktop` launch starts without a
        // login shell's PATH. Setting it here is what lets the shell resolve a
        // toolchain-managed `node`/`bun` the way a terminal does.
        // Windows and macOS keep the inherited environment unchanged.
        #[cfg(target_os = "linux")]
        let environment = {
            let mut environment = environment;
            if let Some(path) = openbitfun_services_core::process_manager::platform_path_env() {
                environment.insert("PATH".to_string(), path.to_string_lossy().into_owned());
            }
            environment
        };
        environment
    }

    fn requested_workdir(input: &Value, context: &ToolUseContext) -> OpenBitFunResult<String> {
        input
            .get("workdir")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|workdir| !workdir.is_empty())
            .map(str::to_string)
            .or_else(|| {
                context
                    .workspace_root()
                    .map(|path| path.to_string_lossy().to_string())
            })
            .ok_or_else(|| {
                OpenBitFunError::tool("workspace root is required for ExecCommand".to_string())
            })
    }

    fn resolve_workdir(input: &Value, context: &ToolUseContext) -> OpenBitFunResult<PathBuf> {
        let raw = Self::requested_workdir(input, context)?;
        let workspace_root = context
            .workspace_root()
            .map(|path| path.to_string_lossy().to_string());
        let resolved = crate::agentic::tools::workspace_paths::resolve_workspace_tool_path(
            &raw,
            workspace_root.as_deref(),
            false,
        )?;

        // The terminal runtime owns the authoritative cwd check immediately before spawn.
        // Avoid a duplicate preflight here: it races with process creation and is especially
        // unreliable for network-mounted local workspaces.
        Ok(PathBuf::from(resolved))
    }

    fn resolve_remote_workdir(input: &Value, context: &ToolUseContext) -> OpenBitFunResult<String> {
        let raw = Self::requested_workdir(input, context)?;
        let resolved = context.resolve_workspace_tool_path(&raw)?;

        // `cd` and command launch happen on the same SSH exec channel, which is the only
        // race-free place to validate this directory. Requiring a separate SFTP stat here made
        // otherwise healthy terminal commands fail whenever the file channel was unavailable.
        Ok(resolved)
    }

    fn argv_for_shell(path: &Path, shell_type: &ShellType, cmd: &str) -> Vec<String> {
        exec_command_argv_for_shell(
            path.to_string_lossy().to_string(),
            exec_command_shell_kind(shell_type),
            cmd,
        )
    }

    async fn resolve_remote_shell(
        remote_exec_port: &Arc<dyn RemoteExecPort>,
        connection_id: &str,
    ) -> RemoteShell {
        let result = remote_exec_port
            .exec_command_once(RemoteExecOneShotCommandRequest {
                connection_id: connection_id.to_string(),
                command: remote_exec_shell_probe_command().to_string(),
                timeout_ms: Some(REMOTE_EXEC_SHELL_PROBE_TIMEOUT_MS),
            })
            .await;

        if let Ok(result) = result {
            if !result.timed_out && !result.interrupted && result.exit_code == 0 {
                if let Some(shell) = parse_remote_shell_probe_output(&result.stdout) {
                    return shell;
                }
            }
        }

        let fallback = fallback_remote_exec_shell();
        RemoteShell {
            path: fallback.path,
            shell_type: terminal_shell_type(fallback.kind),
        }
    }

    async fn has_posix_null_device(context: &ToolUseContext) -> bool {
        if context.is_remote() {
            let Some(connection) = context
                .workspace
                .as_ref()
                .and_then(|workspace| workspace.connection_id())
            else {
                return false;
            };
            let Some(port) = context.remote_exec_port() else {
                return false;
            };
            // Fixed metadata-only probe on the execution host; never inspect a local mirror.
            return matches!(tokio::time::timeout(std::time::Duration::from_secs(3), port.exec_command_once(RemoteExecOneShotCommandRequest {
                connection_id: connection.into(),
                command: "test -c /dev/null && test ! -L /dev/null".into(),
                timeout_ms: Some(3000),
            })).await, Ok(Ok(result)) if result.exit_code == 0 && !result.timed_out && !result.interrupted);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileTypeExt;
            std::fs::symlink_metadata("/dev/null")
                .is_ok_and(|metadata| metadata.file_type().is_char_device())
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    fn remote_login_shell_command(
        workdir: &str,
        cmd: &str,
        shell: &RemoteShell,
        env_snapshot: Option<&RemoteEnvSnapshot>,
    ) -> String {
        remote_exec_login_shell_command(
            workdir,
            cmd,
            &shell.path,
            exec_command_shell_kind(&shell.shell_type),
            env_snapshot,
        )
    }

    fn remote_non_tty_control_wrapper(
        cmd: &str,
        shell_path: &str,
        shell_type: &ShellType,
    ) -> String {
        remote_exec_non_tty_control_wrapper(cmd, shell_path, exec_command_shell_kind(shell_type))
    }

    fn remote_shell_metadata(
        workdir: &str,
        shell: &RemoteShell,
        env_snapshot_applied: bool,
    ) -> ExecCommandShellMetadata {
        let shell_kind = exec_command_shell_kind(&shell.shell_type);
        ExecCommandShellMetadata {
            name: shell.shell_type.name().to_string(),
            kind: shell.shell_type.to_string(),
            path: shell.path.clone(),
            invocation: format!(
                "`cd {} && env ... {} {} <cmd>`",
                exec_command_shell_escape(workdir),
                exec_command_shell_escape(&shell.path),
                remote_exec_shell_login_args(&shell_kind).join(" ")
            ),
            pipeline_failure_policy: exec_command_pipeline_failure_policy(&shell_kind).to_string(),
            remote_env_snapshot_applied: Some(env_snapshot_applied),
        }
    }

    fn shell_invocation_for_model(path: &Path, shell_type: &ShellType) -> String {
        exec_command_shell_invocation_for_model(
            &path.to_string_lossy(),
            exec_command_shell_kind(shell_type),
        )
    }

    fn shell_metadata_value(shell: &ResolvedLocalExecShell) -> ExecCommandShellMetadata {
        let shell_kind = exec_command_shell_kind(&shell.shell_type);
        ExecCommandShellMetadata {
            name: shell.display_name.clone(),
            kind: shell.shell_type.to_string(),
            path: shell.path.to_string_lossy().to_string(),
            invocation: Self::shell_invocation_for_model(&shell.path, &shell.shell_type),
            pipeline_failure_policy: exec_command_pipeline_failure_policy(&shell_kind).to_string(),
            remote_env_snapshot_applied: None,
        }
    }

    fn response_for_assistant(data: &Value) -> String {
        render_exec_command_response_for_assistant(data)
    }

    fn local_lifecycle_status(
        status: TerminalExecProcessLifecycleStatus,
    ) -> ExecCommandLifecycleStatus {
        match status {
            TerminalExecProcessLifecycleStatus::Running => ExecCommandLifecycleStatus::Running,
            TerminalExecProcessLifecycleStatus::Exited => ExecCommandLifecycleStatus::Exited,
            TerminalExecProcessLifecycleStatus::Interrupted => {
                ExecCommandLifecycleStatus::Interrupted
            }
            TerminalExecProcessLifecycleStatus::Killed => ExecCommandLifecycleStatus::Killed,
            TerminalExecProcessLifecycleStatus::Pruned => ExecCommandLifecycleStatus::Pruned,
        }
    }

    fn remote_lifecycle_status(
        status: RemoteExecProcessLifecycleStatus,
    ) -> ExecCommandLifecycleStatus {
        match status {
            RemoteExecProcessLifecycleStatus::Running => ExecCommandLifecycleStatus::Running,
            RemoteExecProcessLifecycleStatus::Exited => ExecCommandLifecycleStatus::Exited,
            RemoteExecProcessLifecycleStatus::Interrupted => {
                ExecCommandLifecycleStatus::Interrupted
            }
            RemoteExecProcessLifecycleStatus::Killed => ExecCommandLifecycleStatus::Killed,
            RemoteExecProcessLifecycleStatus::Pruned => ExecCommandLifecycleStatus::Pruned,
        }
    }

    fn now_unix_seconds() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
    }

    fn start_local_lifecycle_bridge(
        context: &ToolUseContext,
        terminal_port: Arc<dyn TerminalPort>,
        in_flight: InFlightLocalExecHandle,
    ) -> Option<mpsc::UnboundedSender<TerminalExecProcessLifecycleEvent>> {
        let capture_id = context.tool_call_id.clone();
        let agent_session_id = context.session_id.clone();
        let (tx, mut rx) = mpsc::unbounded_channel::<TerminalExecProcessLifecycleEvent>();
        tokio::spawn(async move {
            let event_system = get_global_event_system();
            let output_capture = background_command_output_capture();
            while let Some(event) = rx.recv().await {
                let status = Self::local_lifecycle_status(event.status);
                match event.status {
                    TerminalExecProcessLifecycleStatus::Running => {
                        if in_flight.record_running(event.session_id) {
                            unregister_active_local_exec_session(&terminal_port, event.session_id);
                            kill_local_exec_session(Arc::clone(&terminal_port), event.session_id)
                                .await;
                        } else {
                            register_active_local_exec_session(
                                &terminal_port,
                                event.session_id,
                                agent_session_id.clone(),
                            );
                        }
                    }
                    TerminalExecProcessLifecycleStatus::Exited
                    | TerminalExecProcessLifecycleStatus::Interrupted
                    | TerminalExecProcessLifecycleStatus::Killed
                    | TerminalExecProcessLifecycleStatus::Pruned => {
                        unregister_active_local_exec_session(&terminal_port, event.session_id);
                    }
                }

                if let Some(capture_id) = capture_id.as_deref() {
                    let capture_status = exec_command_lifecycle_background_output_status(status);
                    if let Some(metadata) = output_capture
                        .update_lifecycle(
                            capture_id,
                            event.session_id,
                            capture_status,
                            event.exit_code,
                        )
                        .await
                    {
                        let timestamp = Self::now_unix_seconds();
                        let _ = event_system
                            .emit(BackgroundCommandLifecycle(BackgroundCommandLifecycleInfo {
                                agent_session_id: metadata
                                    .agent_session_id
                                    .or(agent_session_id.clone()),
                                exec_session_id: event.session_id,
                                command: metadata.command,
                                workdir: metadata.workdir,
                                remote: false,
                                tty: metadata.tty,
                                status: exec_command_lifecycle_status_name(status).to_string(),
                                exit_code: event.exit_code,
                                started_at: metadata.started_at,
                                ended_at: metadata.ended_at,
                                timestamp,
                            }))
                            .await;
                    }
                }
            }
        });
        Some(tx)
    }

    fn start_remote_lifecycle_bridge(
        context: &ToolUseContext,
        _tool_name: &str,
    ) -> Option<mpsc::UnboundedSender<RemoteExecProcessLifecycleEvent>> {
        let capture_id = context.tool_call_id.clone()?;
        let agent_session_id = context.session_id.clone();
        let (tx, mut rx) = mpsc::unbounded_channel::<RemoteExecProcessLifecycleEvent>();
        tokio::spawn(async move {
            let event_system = get_global_event_system();
            let output_capture = background_command_output_capture();
            while let Some(event) = rx.recv().await {
                let status = Self::remote_lifecycle_status(event.status);
                let capture_status = exec_command_lifecycle_background_output_status(status);
                if let Some(metadata) = output_capture
                    .update_lifecycle(
                        &capture_id,
                        event.session_id,
                        capture_status,
                        event.exit_code,
                    )
                    .await
                {
                    let timestamp = Self::now_unix_seconds();
                    let _ = event_system
                        .emit(BackgroundCommandLifecycle(BackgroundCommandLifecycleInfo {
                            agent_session_id: metadata
                                .agent_session_id
                                .or(agent_session_id.clone()),
                            exec_session_id: event.session_id,
                            command: metadata.command,
                            workdir: metadata.workdir,
                            remote: true,
                            tty: metadata.tty,
                            status: exec_command_lifecycle_status_name(status).to_string(),
                            exit_code: event.exit_code,
                            started_at: metadata.started_at,
                            ended_at: metadata.ended_at,
                            timestamp,
                        }))
                        .await;
                }
            }
        });
        Some(tx)
    }

    async fn call_remote_pipe(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let parsed_input = exec_command_run_input_from_input(input)
            .ok_or_else(|| OpenBitFunError::tool("cmd is required for ExecCommand".to_string()))?;
        let cmd = parsed_input.cmd;
        let tty = parsed_input.tty;

        let workdir = Self::resolve_remote_workdir(input, context)?;
        let connection_id = context
            .workspace
            .as_ref()
            .and_then(|workspace| workspace.connection_id())
            .ok_or_else(|| {
                OpenBitFunError::tool(
                    "remote connection id is required for ExecCommand".to_string(),
                )
            })?
            .to_string();
        let remote_exec_port = context.remote_exec_port().ok_or_else(|| {
            OpenBitFunError::tool(
                "remote exec runtime service is required for ExecCommand".to_string(),
            )
        })?;
        let yield_time_ms = parsed_input.yield_time_ms;
        let PreparedShell::Remote(shell) = self.take_prepared_shell(input, context).await? else {
            return Err(OpenBitFunError::tool(
                "ExecCommand shell plan does not match remote execution",
            ));
        };
        let env_snapshot = remote_env_snapshot_for(
            remote_exec_port,
            &connection_id,
            &shell.path,
            &shell.shell_type,
        )
        .await;
        let command_body = if tty {
            cmd.to_string()
        } else {
            Self::remote_non_tty_control_wrapper(cmd, &shell.path, &shell.shell_type)
        };
        let command = Self::remote_login_shell_command(
            &workdir,
            &command_body,
            &shell,
            env_snapshot.as_ref(),
        );
        let output_capture_tx = if let Some(capture_id) = context.tool_call_id.as_ref() {
            Some(
                background_command_output_capture()
                    .start_capture(StartBackgroundCommandOutputCapture {
                        capture_id: capture_id.clone(),
                        agent_session_id: context.session_id.clone(),
                        command: cmd.to_string(),
                        workdir: Some(workdir.clone()),
                        remote: true,
                        tty,
                        terminal_size: remote_exec_port.exec_terminal_size(),
                    })
                    .await,
            )
        } else {
            None
        };

        let request = RemoteExecCommandRequest {
            connection_id,
            command,
            tty,
            yield_time_ms: Some(yield_time_ms),
            max_output_chars: None,
            wait_interrupt: context.round_injection_preemption_token().cloned(),
            lifecycle_sink: Self::start_remote_lifecycle_bridge(context, self.name()),
            output_sink: output_capture_tx,
        };
        let progress_bridge = ExecOutputProgressBridge::start(context, self.name());
        let response_result = if let Some(bridge) = progress_bridge.as_ref() {
            remote_exec_port
                .exec_command_streaming(request, bridge.sender())
                .await
        } else {
            remote_exec_port.exec_command(request).await
        };
        if let Some(bridge) = progress_bridge {
            bridge.finish().await;
        }
        let response = match response_result {
            Ok(response) => response,
            Err(error) => {
                if let Some(capture_id) = context.tool_call_id.as_ref() {
                    background_command_output_capture()
                        .finish(capture_id, BackgroundCommandOutputStatus::Failed, None)
                        .await;
                }
                return Err(OpenBitFunError::tool(format!(
                    "ExecCommand failed: {}",
                    error.message
                )));
            }
        };
        let completion = response.completion.map(exec_command_remote_completion);
        if let Some(capture_id) = context.tool_call_id.as_ref() {
            if let Some(session_id) = response.session_id {
                background_command_output_capture()
                    .set_session_id(capture_id, Some(session_id))
                    .await;
            }
            if response.session_id.is_none() {
                background_command_output_capture()
                    .finish(
                        capture_id,
                        exec_command_background_output_status(completion),
                        response.exit_code,
                    )
                    .await;
            }
        }

        let mut data = exec_command_result_value(ExecCommandResultData {
            fields: ExecCommandResultFields {
                chunk_id: response.chunk_id,
                wall_time_seconds: response.wall_time_seconds,
                output: response.output,
                session_id: response.session_id,
                exit_code: response.exit_code,
                original_output_chars: response.original_output_chars,
                completion,
                remote: true,
            },
            workdir: workdir.clone(),
            tty,
            shell: Self::remote_shell_metadata(&workdir, &shell, env_snapshot.is_some()),
        });
        if response.wait_interrupted {
            data["wait_end_reason"] = json!("steered");
        }
        let result_for_assistant = Self::response_for_assistant(&data);

        Ok(vec![ToolResult::Result {
            data,
            result_for_assistant: Some(result_for_assistant),
            image_attachments: None,
        }])
    }
}

fn parse_remote_shell_probe_output(stdout: &str) -> Option<RemoteShell> {
    parse_remote_exec_shell_probe_output(stdout).map(|shell| RemoteShell {
        path: shell.path,
        shell_type: terminal_shell_type(shell.kind),
    })
}

#[async_trait]
impl Tool for ExecCommandTool {
    fn name(&self) -> &str {
        "ExecCommand"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(r#"Run a shell command in the workspace environment (using its native shell, PATH, and installed programs).
- Built-in file/search tools (when available) do not depend on shell binaries like `rg`. If a shell command is missing, inspect exit status/output rather than installing software or rewriting explicitly requested commands.
- `tty=false` (default): pipe-backed stdio (no interactive stdin; use `python -u`/`PYTHONUNBUFFERED=1` or `tty=true` when unbuffered output or terminal semantics are needed). Bash/Zsh/Ksh run with `pipefail`. Redirect `2>&1` when stdout/stderr ordering matters.
- `yield_time_ms` waits for exit or deadline without stopping the process. User steering may also return early while the process keeps running. If still running, reuse the returned `session_id` with `WriteStdin` (poll/input) or `ExecControl` (interrupt/kill) instead of relaunching. Output covers only this call's wait window."#
            .to_string())
    }

    async fn description_with_context(
        &self,
        context: Option<&ToolUseContext>,
    ) -> OpenBitFunResult<String> {
        Self::description_for_context(context).await
    }

    fn short_description(&self) -> String {
        "Run a shell command in the Session's workspace environment.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "x-property-order": ["cmd", "workdir", "tty", "yield_time_ms"],
            "properties": {
                "cmd": {
                    "type": "string",
                    "description": "Shell command to execute in the target environment."
                },
                "workdir": {
                    "type": "string",
                    "description": "Working directory (prefer workspace-relative; defaults to workspace root)."
                },
                "tty": {
                    "type": "boolean",
                    "description": "Allocate a PTY for interactive stdin/terminal programs (default false)."
                },
                "yield_time_ms": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Wait deadline in ms before yielding a running session_id (default 180000)."
                }
            },
            "required": ["cmd"],
            "additionalProperties": false
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "wall_time_seconds": {"type": "number"},
                "output": {"type": "string"},
                "session_id": {"anyOf": [{"type": "integer"}, {"type": "null"}]},
                "exit_code": {"anyOf": [{"type": "integer"}, {"type": "null"}]},
                "wait_end_reason": {"type": "string", "enum": ["steered"]},
                "completion": {
                    "anyOf": [
                        {"type": "null"},
                        {"type": "object", "properties": {
                            "source": {"type": "string"},
                            "status": {"type": "string"}
                        }, "additionalProperties": false}
                    ]
                }
            },
            "required": ["wall_time_seconds", "output", "session_id", "exit_code", "completion"],
            "additionalProperties": false
        })
    }

    fn is_readonly(&self) -> bool {
        false
    }

    fn is_concurrency_safe(&self, _input: Option<&Value>) -> bool {
        true
    }

    fn permission_intents(
        &self,
        input: &Value,
        _context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        let command = exec_command_run_input_from_input(input)
            .map(|parsed| parsed.cmd.trim().to_string())
            .filter(|command| !command.is_empty())
            .ok_or_else(|| OpenBitFunError::validation("cmd is required".to_string()))?;
        Ok(vec![PermissionIntent::new(
            "process.execute",
            vec![command],
        )])
    }

    async fn prepare_permission_intents(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        use tool_runtime::shell_analysis::{
            parse_permission_program, powershell_permission_program, CommandProgram,
        };
        let mut intents = self.permission_intents(input, context)?;
        let shell = self.prepare_shell(input, context).await?;
        let (kind, path, cwd) = match &shell {
            PreparedShell::Local(shell) => (
                shell.shell_type.to_string(),
                shell.path.to_string_lossy().into_owned(),
                Self::resolve_workdir(input, context)?
                    .to_string_lossy()
                    .into_owned(),
            ),
            PreparedShell::Remote(shell) => (
                shell.shell_type.to_string(),
                shell.path.clone(),
                Self::resolve_remote_workdir(input, context)?,
            ),
        };
        let source = intents[0].resources[0].clone();
        let mut program = if matches!(kind.as_str(), "powershell" | "pwsh") && !context.is_remote()
        {
            match super::powershell_parser::parse(Path::new(&path), &source).await {
                Ok(json) => powershell_permission_program(&json, &cwd),
                Err(reason) => CommandProgram::unsupported(reason),
            }
        } else {
            parse_permission_program(&source, &kind, &cwd)
        };
        if program.requires_default_cdpath
            && (context.is_remote()
                || std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()))
        {
            program.complete = false;
            program.reason = Some("directory search via CDPATH cannot be confirmed; use an explicit ./ or absolute target".into());
        }
        if program.requires_null_device && !Self::has_posix_null_device(context).await {
            program.complete = false;
            program.reason =
                Some("the execution host's /dev/null device could not be confirmed".into());
        }
        let mut targets = vec![("read".to_string(), cwd.clone())];
        if program.complete {
            for (action, target) in &program.accesses {
                let absolute = if context.is_remote() {
                    if target.starts_with('/') {
                        target.clone()
                    } else {
                        format!("{}/{}", cwd.trim_end_matches('/'), target)
                    }
                } else {
                    let target = Path::new(target);
                    if target.is_absolute() {
                        target.to_string_lossy().into_owned()
                    } else {
                        Path::new(&cwd).join(target).to_string_lossy().into_owned()
                    }
                };
                targets.push((action.clone(), absolute));
            }
            let inspect = async {
                let expanded =
                    super::permission_glob::expand(context, &program.glob_accesses).await?;
                let mut confirmed = Vec::new();
                for (action, path) in targets.iter().chain(&expanded) {
                    let candidates = crate::agentic::execution::edit_constraint_guard::inspect_shell_permission_path(context, path).await?;
                    confirmed.push((action.clone(), candidates[0].clone()));
                }
                Ok::<_, &'static str>(confirmed)
            };
            match tokio::time::timeout(std::time::Duration::from_secs(3), inspect).await {
                Ok(Ok(confirmed)) => {
                    targets = confirmed;
                    program.glob_accesses.clear();
                }
                result => {
                    program.complete = false;
                    program.reason = Some(match result {
                        Ok(Err(reason)) => reason.to_string(),
                        _ => "command path inspection timed out".into(),
                    });
                }
            }
        }
        // Bind remembered approvals to this exact host-selected execution context.
        let scope = serde_json::to_string(&(
            &kind,
            &path,
            &cwd,
            &source,
            input.get("tty").and_then(Value::as_bool).unwrap_or(false),
        ))
        .map_err(|error| OpenBitFunError::tool(error.to_string()))?;
        intents[0].save_resources = vec![format!(
            "exec-plan:{}",
            crate::agentic::execution::edit_constraint_guard::message_sha256(&scope)
        )];
        intents[0].command = Some(program.plan(&kind, &path, &cwd));
        if let Some(reason) = &program.reason {
            intents[0]
                .display_metadata
                .insert("commandAnalysisReason".into(), json!(reason));
        }
        intents[0]
            .display_metadata
            .insert("shellKind".into(), json!(kind));
        intents[0]
            .display_metadata
            .insert("shellPath".into(), json!(path));
        intents[0]
            .display_metadata
            .insert("workdir".into(), json!(cwd));
        // The cwd remains a directory permission boundary even for opaque commands.
        let paths = if program.complete {
            targets
        } else {
            vec![("read".to_string(), cwd)]
        };
        for (action, target) in paths {
            intents.extend(
                crate::agentic::tools::file_permissions::file_permission_intents(
                    &action,
                    [target.as_str()],
                    context,
                )?,
            );
        }

        Ok(intents)
    }

    async fn release_permission_preparation(&self, input: &Value, context: &ToolUseContext) {
        let mut plans = self.prepared_shells.lock().await;
        if context.tool_call_id.is_some() {
            let prefix = format!("{}:", Self::plan_scope(context));
            plans.retain(|key, _| !key.starts_with(&prefix));
        } else {
            plans.remove(&Self::plan_key(input, context));
        }
    }

    fn manages_own_execution_timeout(&self) -> bool {
        true
    }

    fn round_injection_yieldable(&self) -> bool {
        true
    }

    async fn validate_input(
        &self,
        input: &Value,
        context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        if let Some(message) = exec_command_run_input_validation_message(input) {
            return ValidationResult {
                result: false,
                message: Some(message.to_string()),
                error_code: Some(400),
                meta: None,
            };
        }
        if !context.is_some_and(ToolUseContext::is_remote) {
            if let Some(rejection) = self.check_local_self_kill(input) {
                return rejection;
            }
        }
        if let Some(context) = context {
            let active =
                crate::agentic::execution::edit_constraint_guard::has_active_shell_constraints(
                    context,
                )
                .await;
            #[cfg(test)]
            let active = active
                || self
                    .guard_fixture_state
                    .as_ref()
                    .is_some_and(|s| s.has_enforceable_constraints());
            if active {
                match self.prepare_shell(input, context).await {
                    Ok(shell) => {
                        if let Some(rejection) = self.guard_prepared(input, context, &shell).await {
                            return rejection;
                        }
                    }
                    Err(_) => {
                        return ValidationResult {
                            result: false,
                            message: Some(
                                "Command was not executed: execution shell could not be selected."
                                    .into(),
                            ),
                            error_code: Some(403),
                            meta: Some(
                                json!({"blocks_input_rewrite":true,"executed":false,"failure_kind":"edit_constraint_guard","guard_decision":"deny_shell_context"}),
                            ),
                        }
                    }
                }
            }
        }
        ValidationResult {
            result: true,
            message: None,
            error_code: None,
            meta: None,
        }
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        if context.is_remote() {
            return self.call_remote_pipe(input, context).await;
        }

        let parsed_input = exec_command_run_input_from_input(input)
            .ok_or_else(|| OpenBitFunError::tool("cmd is required for ExecCommand".to_string()))?;
        if let Some(rejection) = self.check_local_self_kill(input) {
            return Err(OpenBitFunError::Validation(
                rejection.message.unwrap_or_default(),
            ));
        }
        let cmd = parsed_input.cmd;
        let workdir = Self::resolve_workdir(input, context)?;
        let tty = parsed_input.tty;
        let PreparedShell::Local(shell) = self.take_prepared_shell(input, context).await? else {
            return Err(OpenBitFunError::tool(
                "ExecCommand shell plan does not match local execution",
            ));
        };
        let yield_time_ms = parsed_input.yield_time_ms;
        let terminal_port = context.terminal_port().ok_or_else(|| {
            OpenBitFunError::tool(
                "terminal runtime service is required for ExecCommand".to_string(),
            )
        })?;
        let output_capture_tx = if let Some(capture_id) = context.tool_call_id.as_ref() {
            Some(
                background_command_output_capture()
                    .start_capture(StartBackgroundCommandOutputCapture {
                        capture_id: capture_id.clone(),
                        agent_session_id: context.session_id.clone(),
                        command: cmd.to_string(),
                        workdir: Some(workdir.to_string_lossy().to_string()),
                        remote: false,
                        tty,
                        terminal_size: terminal_port.exec_terminal_size(),
                    })
                    .await,
            )
        } else {
            None
        };

        let (mut in_flight_guard, in_flight_handle) =
            InFlightLocalExecGuard::new(Arc::clone(terminal_port));
        let request = TerminalExecCommandRequest {
            argv: Self::argv_for_shell(&shell.path, &shell.shell_type, cmd),
            cwd: workdir.clone(),
            env: Self::command_env(),
            tty,
            yield_time_ms: Some(yield_time_ms),
            max_output_chars: None,
            wait_interrupt: context.round_injection_preemption_token().cloned(),
            lifecycle_sink: Self::start_local_lifecycle_bridge(
                context,
                Arc::clone(terminal_port),
                in_flight_handle.clone(),
            ),
            output_sink: output_capture_tx,
        };
        let progress_bridge = ExecOutputProgressBridge::start(context, self.name());
        let response_result = if let Some(bridge) = progress_bridge.as_ref() {
            terminal_port
                .exec_command_streaming(request, bridge.sender())
                .await
        } else {
            terminal_port.exec_command(request).await
        };
        in_flight_guard.disarm();
        if let Some(bridge) = progress_bridge {
            bridge.finish().await;
        }
        let response = match response_result {
            Ok(response) => response,
            Err(error) => {
                if let Some(session_id) = in_flight_handle.session_id() {
                    unregister_active_local_exec_session(terminal_port, session_id);
                }
                if let Some(capture_id) = context.tool_call_id.as_ref() {
                    background_command_output_capture()
                        .finish(capture_id, BackgroundCommandOutputStatus::Failed, None)
                        .await;
                }
                return Err(OpenBitFunError::tool(format!(
                    "ExecCommand failed: {}",
                    error.message
                )));
            }
        };
        if let Some(session_id) = response.session_id {
            register_active_local_exec_session(
                terminal_port,
                session_id,
                context.session_id.clone(),
            );
        } else if let Some(session_id) = in_flight_handle.session_id() {
            unregister_active_local_exec_session(terminal_port, session_id);
        }
        let completion = response.completion.map(exec_command_local_completion);
        if let Some(capture_id) = context.tool_call_id.as_ref() {
            if let Some(session_id) = response.session_id {
                background_command_output_capture()
                    .set_session_id(capture_id, Some(session_id))
                    .await;
            }
            if response.session_id.is_none() {
                background_command_output_capture()
                    .finish(
                        capture_id,
                        exec_command_background_output_status(completion),
                        response.exit_code,
                    )
                    .await;
            }
        }

        let mut data = exec_command_result_value(ExecCommandResultData {
            fields: ExecCommandResultFields {
                chunk_id: response.chunk_id,
                wall_time_seconds: response.wall_time_seconds,
                output: response.output,
                session_id: response.session_id,
                exit_code: response.exit_code,
                original_output_chars: response.original_output_chars,
                completion,
                remote: false,
            },
            workdir: workdir.to_string_lossy().to_string(),
            tty,
            shell: Self::shell_metadata_value(&shell),
        });
        if response.wait_interrupted {
            data["wait_end_reason"] = json!("steered");
        }
        let result_for_assistant = Self::response_for_assistant(&data);

        Ok(vec![ToolResult::Result {
            data,
            result_for_assistant: Some(result_for_assistant),
            image_attachments: None,
        }])
    }
}

#[cfg(test)]
mod tests {
    use super::super::env_snapshot::RemoteEnvSnapshot;
    use super::ExecCommandTool;
    use super::{parse_remote_shell_probe_output, RemoteShell};
    use crate::agentic::tools::framework::{Tool, ToolUseContext};
    use crate::agentic::tools::ToolRuntimeRestrictions;
    use crate::agentic::workspace::WorkspaceBinding;
    use crate::service::remote_ssh::workspace_state::workspace_session_identity;
    use serde_json::json;
    use std::collections::HashMap;
    use std::path::Path;
    use std::path::PathBuf;
    use std::sync::Arc;
    use terminal_core::ShellType;
    use tool_runtime::exec_command::{
        remote_exec_shell_login_args, EXEC_COMMAND_POWERSHELL_UTF8_OUTPUT_PREFIX,
    };

    #[derive(Debug)]
    struct ShellProbeRemoteExecPort {
        probes: std::sync::atomic::AtomicUsize,
        requests:
            tokio::sync::Mutex<Vec<openbitfun_runtime_ports::RemoteExecOneShotCommandRequest>>,
        response: openbitfun_runtime_ports::RemoteExecOneShotCommandResponse,
    }

    impl openbitfun_runtime_ports::RuntimeServicePort for ShellProbeRemoteExecPort {
        fn capability(&self) -> openbitfun_runtime_ports::RuntimeServiceCapability {
            openbitfun_runtime_ports::RuntimeServiceCapability::RemoteExec
        }
    }

    #[async_trait::async_trait]
    impl openbitfun_runtime_ports::RemoteExecPort for ShellProbeRemoteExecPort {
        async fn exec_command_once(
            &self,
            request: openbitfun_runtime_ports::RemoteExecOneShotCommandRequest,
        ) -> openbitfun_runtime_ports::PortResult<
            openbitfun_runtime_ports::RemoteExecOneShotCommandResponse,
        > {
            self.requests.lock().await.push(request);
            self.probes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(self.response.clone())
        }

        async fn exec_command(
            &self,
            _request: openbitfun_runtime_ports::RemoteExecCommandRequest,
        ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::RemoteExecCommandResponse>
        {
            panic!("shell probe must not use managed remote exec sessions");
        }

        async fn exec_command_streaming(
            &self,
            _request: openbitfun_runtime_ports::RemoteExecCommandRequest,
            _output_sink: openbitfun_runtime_ports::RemoteExecStreamingOutputSink,
        ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::RemoteExecCommandResponse>
        {
            panic!("shell probe must not use managed remote exec sessions");
        }

        async fn write_stdin(
            &self,
            _request: openbitfun_runtime_ports::RemoteWriteStdinRequest,
        ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::RemoteExecCommandResponse>
        {
            panic!("shell probe must not write stdin");
        }

        async fn write_stdin_streaming(
            &self,
            _request: openbitfun_runtime_ports::RemoteWriteStdinRequest,
            _output_sink: openbitfun_runtime_ports::RemoteExecStreamingOutputSink,
        ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::RemoteExecCommandResponse>
        {
            panic!("shell probe must not write stdin");
        }

        async fn send_stdin(
            &self,
            _request: openbitfun_runtime_ports::RemoteSendStdinRequest,
        ) -> openbitfun_runtime_ports::PortResult<()> {
            panic!("shell probe must not send stdin");
        }

        async fn control_session(
            &self,
            _request: openbitfun_runtime_ports::RemoteExecControlRequest,
        ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::RemoteExecCommandResponse>
        {
            panic!("shell probe must not control managed sessions");
        }
    }

    #[tokio::test]
    async fn complete_shell_remote_selection_is_reused_until_dispatch() {
        let port = Arc::new(ShellProbeRemoteExecPort {
            probes: Default::default(),
            requests: Default::default(),
            response: openbitfun_runtime_ports::RemoteExecOneShotCommandResponse {
                stdout: "/bin/zsh\n".into(),
                stderr: String::new(),
                exit_code: 0,
                interrupted: false,
                timed_out: false,
            },
        });
        let mut context = remote_tool_context("/remote/project");
        context.runtime_handles = context
            .runtime_handles
            .with_remote_exec_port(Some(port.clone()));
        let tool = ExecCommandTool::new();
        let input = json!({"cmd":"printf x 2>&1", "workdir":"/remote/project"});
        let first = tool.prepare_shell(&input, &context).await.unwrap();
        let second = tool.take_prepared_shell(&input, &context).await.unwrap();
        let (super::PreparedShell::Remote(first), super::PreparedShell::Remote(second)) =
            (first, second)
        else {
            panic!("remote plan required");
        };
        assert_eq!(first.path, second.path);
        assert_eq!(first.shell_type, second.shell_type);
        assert_eq!(port.probes.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(tool.prepared_shells.lock().await.is_empty());
    }

    pub(super) fn local_tool_context(workspace: &Path) -> ToolUseContext {
        ToolUseContext {
            tool_call_id: None,
            agent_type: Some("Standard".to_string()),
            session_id: None,
            dialog_turn_id: None,
            workspace: Some(WorkspaceBinding::new(None, workspace.to_path_buf())),
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: HashMap::new(),
            computer_use_host: None,
            runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::default(),
        }
    }

    pub(super) fn remote_tool_context(root: &str) -> ToolUseContext {
        let session_identity =
            workspace_session_identity(root, Some("conn-1"), Some("remote-host"))
                .expect("remote session identity should build");
        ToolUseContext {
            tool_call_id: None,
            agent_type: Some("Standard".to_string()),
            session_id: None,
            dialog_turn_id: None,
            workspace: Some(WorkspaceBinding::new_remote(
                None,
                PathBuf::from(root),
                "conn-1".to_string(),
                "Remote Host".to_string(),
                session_identity,
            )),
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: HashMap::new(),
            computer_use_host: None,
            runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::default(),
        }
    }

    #[test]
    fn local_workdir_resolves_relative_input_without_a_preflight_stat() {
        let workspace = tempfile::tempdir().expect("temporary workspace");
        let context = local_tool_context(workspace.path());

        let resolved =
            ExecCommandTool::resolve_workdir(&json!({"workdir": "src/../tests"}), &context)
                .expect("relative workdir should resolve from the workspace root");

        assert_eq!(resolved, workspace.path().join("tests"));
        assert!(
            !resolved.exists(),
            "resolution should not preflight the directory before terminal spawn"
        );
    }

    #[test]
    fn remote_workdir_resolves_relative_input_without_filesystem_service() {
        let context = remote_tool_context("/home/me/project");

        let resolved =
            ExecCommandTool::resolve_remote_workdir(&json!({"workdir": r"crates\core"}), &context)
                .expect("remote relative workdir should use POSIX workspace semantics");

        assert_eq!(resolved, "/home/me/project/crates/core");
        assert!(
            context.ws_fs().is_none(),
            "the regression context has no SFTP service"
        );
    }

    #[test]
    fn remote_workdir_preserves_absolute_paths_including_outside_workspace() {
        let context = remote_tool_context("/home/me/project");

        assert_eq!(
            ExecCommandTool::resolve_remote_workdir(&json!({}), &context)
                .expect("omitted workdir should use the workspace root"),
            "/home/me/project"
        );
        assert_eq!(
            ExecCommandTool::resolve_remote_workdir(
                &json!({"workdir": "/home/me/project/crates/core"}),
                &context,
            )
            .expect("workspace-contained absolute workdir should remain supported"),
            "/home/me/project/crates/core"
        );

        for external_workdir in ["/home/me/other-project", "../other-project"] {
            let resolved = ExecCommandTool::resolve_remote_workdir(
                &json!({"workdir": external_workdir}),
                &context,
            )
            .expect("remote workdir outside current workspace should be allowed");
            assert_eq!(resolved, "/home/me/other-project");
        }
    }

    #[test]
    fn powershell_commands_force_utf8_output() {
        let argv = ExecCommandTool::argv_for_shell(
            Path::new("pwsh"),
            &ShellType::PowerShellCore,
            "Get-Content README.md",
        );

        assert_eq!(argv[1], "-Command");
        assert!(argv[2].starts_with(EXEC_COMMAND_POWERSHELL_UTF8_OUTPUT_PREFIX));
        assert!(argv[2].contains("Get-Content README.md"));
    }

    #[test]
    fn powershell_utf8_output_prefix_is_not_duplicated() {
        let script = format!("{EXEC_COMMAND_POWERSHELL_UTF8_OUTPUT_PREFIX}Write-Output ok");
        let argv =
            ExecCommandTool::argv_for_shell(Path::new("pwsh"), &ShellType::PowerShellCore, &script);

        assert_eq!(argv[2], script);
    }

    #[test]
    fn response_notes_empty_non_tty_output_may_be_buffered() {
        let data = json!({
            "wall_time_seconds": 30.0,
            "output": "",
            "session_id": 42,
            "exit_code": null,
            "tty": false,
        });

        let assistant = ExecCommandTool::response_for_assistant(&data);

        assert!(assistant.contains("<note>"));
        assert!(assistant.contains("block-buffer pipe output"));
    }

    #[test]
    fn response_does_not_note_empty_tty_output() {
        let data = json!({
            "wall_time_seconds": 30.0,
            "output": "",
            "session_id": 42,
            "exit_code": null,
            "tty": true,
        });

        let assistant = ExecCommandTool::response_for_assistant(&data);

        assert!(!assistant.contains("<note>"));
    }

    #[test]
    fn remote_login_shell_command_wraps_workdir_env_shell_and_user_command() {
        let shell = RemoteShell {
            path: "/bin/bash".to_string(),
            shell_type: ShellType::Bash,
        };
        let command = ExecCommandTool::remote_login_shell_command(
            "/home/me/project",
            "printf 'hi'",
            &shell,
            None,
        );

        assert!(command.starts_with("cd '/home/me/project' && env "));
        assert!(command.contains("'OPENBITFUN_NONINTERACTIVE=1'"));
        assert!(command.ends_with(" '/bin/bash' -o pipefail -lc 'printf '\\''hi'\\'''"));
    }

    #[test]
    fn remote_login_shell_command_injects_snapshot_before_tool_env() {
        let shell = RemoteShell {
            path: "/bin/bash".to_string(),
            shell_type: ShellType::Bash,
        };
        let snapshot = RemoteEnvSnapshot {
            env: HashMap::from([
                ("PATH".to_string(), "/home/me/.nvm/bin:/usr/bin".to_string()),
                ("TERM".to_string(), "xterm-256color".to_string()),
            ]),
        };
        let command = ExecCommandTool::remote_login_shell_command(
            "/home/me/project",
            "node --version",
            &shell,
            Some(&snapshot),
        );

        assert!(command.contains("'PATH=/home/me/.nvm/bin:/usr/bin'"));
        assert!(command.contains("'TERM=dumb'"));
        assert!(!command.contains("'TERM=xterm-256color'"));
    }

    #[test]
    fn remote_login_shell_command_uses_snapshot_without_interactive_startup() {
        let shell = RemoteShell {
            path: "/bin/bash".to_string(),
            shell_type: ShellType::Bash,
        };
        let snapshot = RemoteEnvSnapshot {
            env: HashMap::from([("PATH".to_string(), "/home/me/.nvm/bin:/usr/bin".to_string())]),
        };
        let command = ExecCommandTool::remote_login_shell_command(
            "/home/me/project",
            "node --version",
            &shell,
            Some(&snapshot),
        );

        assert!(command.contains("'PATH=/home/me/.nvm/bin:/usr/bin'"));
        assert!(command.ends_with(" '/bin/bash' -o pipefail -lc 'node --version'"));
        assert!(!command.contains(" -lic "));
    }

    #[test]
    fn remote_non_tty_control_wrapper_cleans_process_group_after_interrupt_grace() {
        let wrapper = ExecCommandTool::remote_non_tty_control_wrapper(
            "python3 -c 'print(1)'",
            "/bin/bash",
            &ShellType::Bash,
        );

        assert!(wrapper
            .contains("setsid \"$__openbitfun_shell\" -o pipefail -lc \"$__openbitfun_cmd\" &"));
        assert!(wrapper.contains("trap '__openbitfun_stop INT 130 2' INT"));
        assert!(wrapper.contains("trap '__openbitfun_stop KILL 137 0' TERM"));
        assert!(wrapper.contains("__openbitfun_grace=${3:-2}"));
        assert!(wrapper.contains("sleep \"$__openbitfun_grace\""));
        assert!(wrapper.contains("kill -KILL \"-$__openbitfun_pgid\""));
        assert!(wrapper.contains("__openbitfun_cmd='python3 -c '\\''print(1)'\\'''"));
    }

    #[test]
    fn remote_shell_probe_prefers_first_plausible_shell_path() {
        let shell = parse_remote_shell_probe_output("\n/bin/zsh\n/usr/bin/bash\n")
            .expect("shell should parse");

        assert_eq!(shell.path, "/bin/zsh");
        assert_eq!(shell.shell_type, ShellType::Zsh);
    }

    #[test]
    fn remote_shell_probe_preserves_unknown_shell_metadata() {
        let shell = parse_remote_shell_probe_output("\n/usr/local/bin/xonsh\n")
            .expect("shell should parse");
        let metadata = ExecCommandTool::remote_shell_metadata("/home/me/project", &shell, false);

        assert_eq!(shell.path, "/usr/local/bin/xonsh");
        assert_eq!(shell.shell_type, ShellType::Custom("xonsh".to_string()));
        assert_eq!(metadata.name, "xonsh");
        assert_eq!(metadata.kind, "xonsh");
        assert_eq!(metadata.path, "/usr/local/bin/xonsh");
    }

    #[tokio::test]
    async fn remote_shell_probe_uses_stdout_only() {
        let remote_exec_port: Arc<dyn openbitfun_runtime_ports::RemoteExecPort> =
            Arc::new(ShellProbeRemoteExecPort {
                probes: Default::default(),
                requests: Default::default(),
                response: openbitfun_runtime_ports::RemoteExecOneShotCommandResponse {
                    stdout: "/bin/bash\n".to_string(),
                    stderr: "/tmp/not-a-shell-from-stderr\n".to_string(),
                    exit_code: 0,
                    interrupted: false,
                    timed_out: false,
                },
            });

        let shell = ExecCommandTool::resolve_remote_shell(&remote_exec_port, "conn-1").await;

        assert_eq!(shell.path, "/bin/bash");
        assert_eq!(shell.shell_type, ShellType::Bash);
    }

    #[test]
    fn remote_shell_args_enable_pipefail_without_interactive_startup() {
        assert_eq!(
            remote_exec_shell_login_args(&super::exec_command_shell_kind(&ShellType::Bash)),
            &["-o", "pipefail", "-lc"]
        );
        assert_eq!(
            remote_exec_shell_login_args(&super::exec_command_shell_kind(&ShellType::Sh)),
            &["-lc"]
        );
    }

    #[tokio::test]
    async fn description_with_context_adds_remote_note_for_remote_workspaces() {
        let tool = ExecCommandTool::new();
        let base = tool.description().await.expect("description should build");
        let remote_context = remote_tool_context("/home/me/project");

        let remote_desc = tool
            .description_with_context(Some(&remote_context))
            .await
            .expect("contextual description should build");

        assert_ne!(base, remote_desc);
        assert!(remote_desc.contains("**Remote workspace:**"));
        assert!(remote_desc.contains("SSH server"));
        assert!(remote_desc.contains("POSIX"));
    }

    #[tokio::test]
    async fn local_exec_requires_injected_terminal_provider() {
        let tool = ExecCommandTool::new();
        let context = ToolUseContext {
            tool_call_id: None,
            agent_type: Some("Standard".to_string()),
            session_id: None,
            dialog_turn_id: None,
            workspace: None,
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: HashMap::new(),
            computer_use_host: None,
            runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::default(),
        };
        let workdir = std::env::current_dir().expect("test workdir should exist");

        let error = tool
            .call_impl(
                &json!({
                    "cmd": "echo should-not-run",
                    "workdir": workdir.to_string_lossy().to_string(),
                    "yield_time_ms": 0,
                }),
                &context,
            )
            .await
            .expect_err("local ExecCommand must require an injected terminal provider");

        assert!(error
            .to_string()
            .contains("terminal runtime service is required for ExecCommand"));
    }

    /// The terminal executor clears the inherited environment and applies this
    /// map, so the shell only sees a login-shell PATH if it is part of the map.
    #[cfg(target_os = "linux")]
    #[test]
    fn noninteractive_shell_environment_carries_the_merged_platform_path() {
        let environment = ExecCommandTool::command_env();

        let path = environment
            .get("PATH")
            .expect("a Linux non-interactive shell needs PATH");
        let expected = openbitfun_services_core::process_manager::platform_path_env()
            .expect("Linux always resolves a platform PATH");
        assert_eq!(path, &expected.to_string_lossy());
        // A shell launched without a login-shell PATH must still reach the
        // directories the app restores for every other child process.
        let entries: Vec<PathBuf> = std::env::split_paths(path).collect();
        for platform_entry in openbitfun_services_core::system::platform_path_entries() {
            assert!(
                entries.contains(&platform_entry),
                "shell PATH is missing {}: {path}",
                platform_entry.display()
            );
        }

        // The non-interactive contract is additive, not replaced.
        assert_eq!(
            environment
                .get("OPENBITFUN_NONINTERACTIVE")
                .map(String::as_str),
            Some("1")
        );
        assert_eq!(environment.get("NO_COLOR").map(String::as_str), Some("1"));
        assert_eq!(
            environment.get("GIT_TERMINAL_PROMPT").map(String::as_str),
            Some("0")
        );
    }
    #[tokio::test]
    async fn command_permission_preflight_matches_nodes_and_protects_file_targets() {
        use openbitfun_agent_runtime::permission::{plan_permission_intents, PermissionIntentPlan};
        use openbitfun_runtime_ports::{
            PermissionEffect, PermissionPolicyPreset, PermissionResourceCaseSensitivity,
            PermissionRule, ResolvedPermissionPolicy,
        };
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir(directory.path().join("sub")).unwrap();
        let context = local_tool_context(directory.path());
        let tool = ExecCommandTool::new();
        let mut rules = PermissionPolicyPreset::Ask.baseline_rules();
        rules.push(PermissionRule::new(
            "process.execute",
            "git clone *",
            PermissionEffect::Allow,
        ));
        rules.push(PermissionRule::new(
            "process.execute",
            "echo *",
            PermissionEffect::Allow,
        ));
        let policy = ResolvedPermissionPolicy::new(rules, vec![]);
        for (source, allowed) in [
            ("git status --short", true),
            ("ls -la", true),
            ("cd ./sub", true),
            ("cd ./sub && cat README.md", true),
            ("cd ./sub; cat README.md", true),
            ("pushd ./sub && popd && pwd", true),
            ("cd ./sub && cat .env", false),
            ("cd / && pwd", false),
            ("cd ./sub && touch marker", false),
            ("git clone 'url with spaces'", true),
            ("git clone repo && git status", true),
            ("git clone repo && touch marker", false),
            ("cat .env", false),
            ("echo data > .env", false),
            ("echo data > output.txt", true),
            ("git clone $(touch marker)", false),
            ("cat *.txt", true),
        ] {
            let input = json!({"cmd":source});
            tool.prepared_shells.lock().await.insert(
                ExecCommandTool::plan_key(&input, &context),
                super::PreparedShell::Local(super::ResolvedLocalExecShell {
                    display_name: "Bash".into(),
                    path: PathBuf::from("/bin/bash"),
                    shell_type: ShellType::Bash,
                }),
            );
            let intents = tool
                .prepare_permission_intents(&input, &context)
                .await
                .unwrap();
            assert_eq!(intents[0].action, "process.execute");
            assert!(intents[0].save_resources[0].starts_with("exec-plan:"));
            let decision = plan_permission_intents(
                intents,
                &policy,
                &[],
                PermissionResourceCaseSensitivity::Sensitive,
            );
            assert_eq!(
                decision == PermissionIntentPlan::Allowed,
                allowed,
                "{source}: {decision:?}"
            );
            tool.release_permission_preparation(&input, &context).await;
            assert!(tool.prepared_shells.lock().await.is_empty());
        }
        assert!(!directory.path().join("marker").exists());
        assert!(!directory.path().join("output.txt").exists());
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn command_permission_read_pipeline_regressions_use_only_default_policy() {
        use openbitfun_agent_runtime::permission::{plan_permission_intents, PermissionIntentPlan};
        use openbitfun_runtime_ports::{
            PermissionEffect, PermissionPolicyPreset, PermissionResourceCaseSensitivity,
            PermissionRule, ResolvedPermissionPolicy,
        };
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir(directory.path().join("games")).unwrap();
        for name in ["README.md", "app.js", "styles.css", ".env"] {
            std::fs::write(directory.path().join(name), "fixture").unwrap();
        }
        std::fs::write(directory.path().join("games/snake.js"), "fixture").unwrap();
        let context = local_tool_context(directory.path());
        let tool = ExecCommandTool::new();
        let baseline = PermissionPolicyPreset::Ask.baseline_rules();
        let policy = ResolvedPermissionPolicy::new(baseline.clone(), vec![]);
        for (source, allowed) in [
            ("cat README.md 2>/dev/null | head -100", true),
            ("ls -la games; echo ---; wc -l app.js styles.css; echo ---; git log --oneline -10 2>/dev/null", true),
            ("head -c 600 styles.css; echo; echo '---'; grep -o 'snake-[a-z-]\\*' styles.css | sort -u | head; echo '--- git'; git rev-parse --is-inside-work-tree 2>&1", true),
            ("ls -la && printf '\n--- git ---\n' && git log --oneline -10 && printf '\n--- files ---\n' && find . -maxdepth 2 -type f -not -path './.git/*' | head -100", true),
            ("find . -maxdepth 3 -type f | sort && printf '\n--- sizes ---\n' && wc -l $(find . -type f -name '*.js' -o -name '*.html' -o -name '*.css' | sort)", false),
            ("grep -h -E \"name: '|subtitle: '\" games/*.js", true),
            ("cd ./games && grep -h -E 'name' *.js", true),
            ("cat .e*", false),
            ("find . -delete", false),
            ("find . -exec touch marker \\;", false),
            ("find . -fprint output", false),
            ("printf -v CDPATH %s outside; cat README.md", false),
            ("printf '%n' CDPATH; cat README.md", false),
            ("echo '.env'", true),
            ("grep -o '.env' styles.css", true),
            ("echo hello > output", false),
            ("echo hello 2>/dev/tty", false),
            ("echo $(touch marker)", false),
            ("head -c 600 .env", false),
            ("grep -f .env styles.css", false),
            ("sort .env", false),
            ("sort -o output styles.css", false),
            ("git log --output=output", false),
        ] {
            for shell_type in [ShellType::Bash, ShellType::Zsh, ShellType::Sh] {
                let input = json!({"cmd":source});
                tool.prepared_shells.lock().await.insert(ExecCommandTool::plan_key(&input, &context),
                    super::PreparedShell::Local(super::ResolvedLocalExecShell {display_name: shell_type.to_string(), path: PathBuf::from("/bin/sh"), shell_type}));
                let intents = tool.prepare_permission_intents(&input, &context).await.unwrap();
                if allowed { assert!(!intents.iter().any(|intent| intent.action == "external_directory"), "{source}: {intents:?}"); }
                let decision = plan_permission_intents(intents.clone(), &policy, &[], PermissionResourceCaseSensitivity::Sensitive);
                assert_eq!(decision == PermissionIntentPlan::Allowed, allowed, "{source}: {decision:?}");
                if allowed {
                    let mut rules = baseline.clone();
                    rules.push(PermissionRule::new("process.execute", "*", PermissionEffect::Deny));
                    assert_ne!(plan_permission_intents(intents, &ResolvedPermissionPolicy::new(rules, vec![]), &[], PermissionResourceCaseSensitivity::Sensitive), PermissionIntentPlan::Allowed);
                }
                tool.release_permission_preparation(&input, &context).await;
            }
        }
        assert!(!directory.path().join("output").exists());
        assert!(!directory.path().join("marker").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn command_permission_glob_keeps_symlink_targets_protected() {
        use openbitfun_agent_runtime::permission::{plan_permission_intents, PermissionIntentPlan};
        use openbitfun_runtime_ports::{
            PermissionPolicyPreset, PermissionResourceCaseSensitivity, ResolvedPermissionPolicy,
        };
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("private.js"), "fixture").unwrap();
        std::fs::create_dir(directory.path().join("games")).unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("private.js"),
            directory.path().join("games/link.js"),
        )
        .unwrap();
        let context = local_tool_context(directory.path());
        let tool = ExecCommandTool::new();
        let input = json!({"cmd":"grep -E name games/*.js"});
        tool.prepared_shells.lock().await.insert(
            ExecCommandTool::plan_key(&input, &context),
            super::PreparedShell::Local(super::ResolvedLocalExecShell {
                display_name: "Bash".into(),
                path: PathBuf::from("/bin/bash"),
                shell_type: ShellType::Bash,
            }),
        );
        let intents = tool
            .prepare_permission_intents(&input, &context)
            .await
            .unwrap();
        assert!(intents
            .iter()
            .any(|intent| intent.action == "external_directory"));
        assert_ne!(
            plan_permission_intents(
                intents,
                &ResolvedPermissionPolicy::new(
                    PermissionPolicyPreset::Ask.baseline_rules(),
                    vec![]
                ),
                &[],
                PermissionResourceCaseSensitivity::Sensitive
            ),
            PermissionIntentPlan::Allowed
        );
        tool.release_permission_preparation(&input, &context).await;
    }

    #[tokio::test]
    async fn command_permission_null_device_checks_the_execution_host() {
        for (exit_code, timed_out, interrupted, expected) in [
            (0, false, false, true),
            (1, false, false, false),
            (0, true, false, false),
            (0, false, true, false),
        ] {
            let port = Arc::new(ShellProbeRemoteExecPort {
                probes: Default::default(),
                requests: Default::default(),
                response: openbitfun_runtime_ports::RemoteExecOneShotCommandResponse {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit_code,
                    timed_out,
                    interrupted,
                },
            });
            let mut context = remote_tool_context("/remote/project");
            context.runtime_handles = context
                .runtime_handles
                .with_remote_exec_port(Some(port.clone()));
            assert_eq!(
                ExecCommandTool::has_posix_null_device(&context).await,
                expected
            );
            let requests = port.requests.lock().await;
            assert_eq!(requests.len(), 1);
            assert_eq!(
                requests[0].connection_id,
                context.workspace.as_ref().unwrap().connection_id().unwrap()
            );
            assert_eq!(
                requests[0].command,
                "test -c /dev/null && test ! -L /dev/null"
            );
        }
        // A controller's device is never evidence about an unavailable target.
        assert!(
            !ExecCommandTool::has_posix_null_device(&remote_tool_context("/remote/project")).await
        );
    }

    #[tokio::test]
    async fn command_permission_remote_preflight_uses_target_shell_and_posix_paths() {
        let port = Arc::new(ShellProbeRemoteExecPort {
            probes: Default::default(),
            requests: Default::default(),
            response: openbitfun_runtime_ports::RemoteExecOneShotCommandResponse {
                stdout: "/bin/zsh\n".into(),
                stderr: String::new(),
                exit_code: 0,
                interrupted: false,
                timed_out: false,
            },
        });
        let mut context = remote_tool_context("/remote/project");
        context.runtime_handles = context
            .runtime_handles
            .with_remote_exec_port(Some(port.clone()));
        let tool = ExecCommandTool::new();
        let input = json!({"cmd":"cat README.md","workdir":"/remote/project"});
        let first = tool
            .prepare_permission_intents(&input, &context)
            .await
            .unwrap();
        let second = tool
            .prepare_permission_intents(&input, &context)
            .await
            .unwrap();
        assert_eq!(first[0].save_resources, second[0].save_resources);
        let plan = first[0].command.as_ref().unwrap();
        assert_eq!(plan.shell_kind, "zsh");
        assert_eq!(plan.shell_path, "/bin/zsh");
        assert!(!plan.complete); // No workspace metadata provider: never inspect a local mirror.
        assert!(first[0]
            .display_metadata
            .contains_key("commandAnalysisReason"));
        assert!(first
            .iter()
            .any(|intent| intent.resources.contains(&"/remote/project".into())));
        assert_eq!(port.probes.load(std::sync::atomic::Ordering::SeqCst), 1);
        tool.release_permission_preparation(&input, &context).await;
    }
}

#[cfg(all(test, unix))]
#[path = "guard_tests.rs"]
mod guard_tests;

#[cfg(test)]
#[path = "command_steering_tests.rs"]
mod steering_tests;
