//! Registry and clean process-group teardown for active local `ExecCommand`
//! sessions.
//!
//! `terminal_core::get_global_exec_process_manager()` lives in a process-wide
//! `OnceLock`, so Rust statics do not drop its child processes on exit. Tracking
//! live local exec sessions here lets turn cancellation, CLI `exec` exit,
//! `SIGINT`/`SIGTERM` handling, and host shutdown terminate every remaining
//! child process group cleanly instead of leaving orphaned `PPID=1` processes.

use openbitfun_runtime_ports::{
    PortErrorKind, TerminalExecControlAction, TerminalExecControlOrigin,
    TerminalExecControlRequest, TerminalPort,
};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};
use std::time::Duration;

const SHUTDOWN_KILL_YIELD_MS: u64 = 500;
const SHUTDOWN_KILL_TIMEOUT: Duration = Duration::from_millis(1_500);

#[derive(Clone)]
struct ActiveLocalExecEntry {
    terminal_port: Weak<dyn TerminalPort>,
    agent_session_id: Option<String>,
}

static ACTIVE_LOCAL_EXEC_SESSIONS: OnceLock<StdMutex<HashMap<(usize, i32), ActiveLocalExecEntry>>> =
    OnceLock::new();

fn registry() -> &'static StdMutex<HashMap<(usize, i32), ActiveLocalExecEntry>> {
    ACTIVE_LOCAL_EXEC_SESSIONS.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn port_key(terminal_port: &Arc<dyn TerminalPort>) -> usize {
    Arc::as_ptr(terminal_port) as *const () as usize
}

pub(super) fn register_active_local_exec_session(
    terminal_port: &Arc<dyn TerminalPort>,
    session_id: i32,
    agent_session_id: Option<String>,
) {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, entry| entry.terminal_port.strong_count() > 0);
    map.insert(
        (port_key(terminal_port), session_id),
        ActiveLocalExecEntry {
            terminal_port: Arc::downgrade(terminal_port),
            agent_session_id,
        },
    );
}

pub(super) fn unregister_active_local_exec_session(
    terminal_port: &Arc<dyn TerminalPort>,
    session_id: i32,
) {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(&(port_key(terminal_port), session_id));
}

#[derive(Default)]
struct InFlightState {
    session_id: Option<i32>,
    cancelled: bool,
}

/// Shared handoff between `ExecCommandTool::call_impl` and its lifecycle bridge.
#[derive(Clone)]
pub(super) struct InFlightLocalExecHandle {
    state: Arc<StdMutex<InFlightState>>,
}

impl InFlightLocalExecHandle {
    /// Record the newly spawned local session ID. Returns `true` if the owning
    /// `call_impl` future was already cancelled/dropped and the session should
    /// be terminated immediately.
    pub(super) fn record_running(&self, session_id: i32) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.session_id = Some(session_id);
        state.cancelled
    }

    pub(super) fn session_id(&self) -> Option<i32> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .session_id
    }
}

/// Drop guard that kills an in-flight local `ExecCommand` child process group
/// when the tool future is cancelled/dropped before returning. Disarmed on
/// normal return so intentionally yielded background processes stay alive for
/// `WriteStdin` / `ExecControl` until session or process teardown.
pub(super) struct InFlightLocalExecGuard {
    state: Arc<StdMutex<InFlightState>>,
    terminal_port: Arc<dyn TerminalPort>,
    armed: bool,
}

impl InFlightLocalExecGuard {
    pub(super) fn new(terminal_port: Arc<dyn TerminalPort>) -> (Self, InFlightLocalExecHandle) {
        let state = Arc::new(StdMutex::new(InFlightState::default()));
        let handle = InFlightLocalExecHandle {
            state: Arc::clone(&state),
        };
        let guard = Self {
            state,
            terminal_port,
            armed: true,
        };
        (guard, handle)
    }

    pub(super) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for InFlightLocalExecGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let session_to_kill = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.cancelled = true;
            state.session_id
        };
        if let Some(session_id) = session_to_kill {
            unregister_active_local_exec_session(&self.terminal_port, session_id);
            let port = Arc::clone(&self.terminal_port);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    kill_local_exec_session(port, session_id).await;
                });
            }
        }
    }
}

pub(super) async fn kill_local_exec_session(
    terminal_port: Arc<dyn TerminalPort>,
    session_id: i32,
) -> bool {
    let request = TerminalExecControlRequest {
        session_id,
        action: TerminalExecControlAction::Kill,
        origin: TerminalExecControlOrigin::OutOfBand,
        yield_time_ms: Some(SHUTDOWN_KILL_YIELD_MS),
        max_output_chars: Some(0),
    };
    match tokio::time::timeout(
        SHUTDOWN_KILL_TIMEOUT,
        terminal_port.control_session(request),
    )
    .await
    {
        Ok(Ok(_)) => true,
        Ok(Err(error)) if error.kind == PortErrorKind::NotFound => false,
        Ok(Err(error)) => {
            log::debug!(
                "Failed to kill local ExecCommand session {}: {}",
                session_id,
                error.message
            );
            false
        }
        Err(_) => {
            log::debug!(
                "Timed out waiting for local ExecCommand session {} kill confirmation",
                session_id
            );
            false
        }
    }
}

async fn terminate_entries(targets: Vec<(i32, Arc<dyn TerminalPort>)>) -> usize {
    if targets.is_empty() {
        return 0;
    }
    let results = futures::future::join_all(
        targets
            .into_iter()
            .map(|(session_id, port)| kill_local_exec_session(port, session_id)),
    )
    .await;
    results.into_iter().filter(|killed| *killed).count()
}

/// Terminate all active local `ExecCommand` sessions belonging to any of the
/// specified agent session IDs (for example, a headless `exec` session and its
/// linked subagent sessions).
pub async fn terminate_active_local_exec_sessions_for_agent_sessions(
    agent_session_ids: &[String],
) -> usize {
    if agent_session_ids.is_empty() {
        return 0;
    }
    let filter: HashSet<&str> = agent_session_ids.iter().map(String::as_str).collect();
    let targets = {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        let matching_keys: Vec<(usize, i32)> = map
            .iter()
            .filter_map(|(&key, entry)| {
                entry
                    .agent_session_id
                    .as_deref()
                    .is_some_and(|id| filter.contains(id))
                    .then_some(key)
            })
            .collect();
        let mut drained = Vec::with_capacity(matching_keys.len());
        for key in matching_keys {
            if let Some(entry) = map.remove(&key) {
                if let Some(port) = entry.terminal_port.upgrade() {
                    drained.push((key.1, port));
                }
            }
        }
        drained
    };
    terminate_entries(targets).await
}

/// Terminate every remaining active local `ExecCommand` session in this
/// process. Intended for process shutdown (`SIGINT`/`SIGTERM`/exit).
pub async fn terminate_active_local_exec_sessions() -> usize {
    let targets = {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        map.drain()
            .filter_map(|((_, session_id), entry)| {
                entry.terminal_port.upgrade().map(|port| (session_id, port))
            })
            .collect::<Vec<_>>()
    };
    terminate_entries(targets).await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::agentic::tools::framework::{Tool, ToolResult, ToolUseContext};
    use crate::agentic::tools::implementations::exec_command::ExecCommandTool;
    use crate::agentic::workspace::WorkspaceBinding;
    use serde_json::json;
    use terminal_core::exec::ExecProcessManager;
    use terminal_core::TerminalRuntimePort;

    fn process_is_alive(pid: u32) -> bool {
        #[cfg(target_os = "linux")]
        {
            let stat_path = format!("/proc/{pid}/stat");
            match std::fs::read_to_string(stat_path) {
                Ok(stat) => {
                    // Exclude zombie ('Z') processes.
                    stat.rfind(')')
                        .and_then(|idx| stat[idx + 1..].split_ascii_whitespace().next())
                        .is_some_and(|state| state != "Z")
                }
                Err(_) => false,
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            openbitfun_services_core::process_manager::create_command("kill")
                .args(["-0", &pid.to_string()])
                .status()
                .is_ok_and(|status| status.success())
        }
    }

    async fn wait_for_pid_file(path: &std::path::Path) -> u32 {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(content) = std::fs::read_to_string(path) {
                if let Ok(pid) = content.trim().parse::<u32>() {
                    return pid;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for child pid file {}",
                path.display()
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    async fn wait_until_process_exits(pid: u32) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while process_is_alive(pid) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "child process {pid} survived teardown"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    #[tokio::test]
    async fn yielded_background_process_group_is_killed_on_agent_session_teardown() {
        let workspace = tempfile::tempdir().expect("tempdir");
        let pid_file = workspace.path().join("child.pid");
        let manager = Arc::new(ExecProcessManager::default());
        let port: Arc<dyn TerminalPort> = Arc::new(TerminalRuntimePort::new(Arc::clone(&manager)));

        let agent_session_id = format!("test-teardown-yield-{}", uuid::Uuid::new_v4());
        let mut context = ToolUseContext::for_tool_listing(
            Some(WorkspaceBinding::new(None, workspace.path().to_path_buf())),
            None,
        );
        context.session_id = Some(agent_session_id.clone());
        context.runtime_handles = context
            .runtime_handles
            .with_terminal_port(Some(Arc::clone(&port)));

        let tool = ExecCommandTool::new();
        let cmd = format!("sleep 60 & echo $! > '{}' ; wait", pid_file.display());
        let results = tool
            .call_impl(
                &json!({
                    "cmd": cmd,
                    "yield_time_ms": 200,
                }),
                &context,
            )
            .await
            .expect("yielded background command should succeed");

        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected tool result");
        };
        let exec_session_id = data["session_id"]
            .as_i64()
            .expect("background command should yield an active session_id")
            as i32;
        assert!(manager.is_session_active(exec_session_id).await);

        let child_pid = wait_for_pid_file(&pid_file).await;
        assert!(
            process_is_alive(child_pid),
            "background child should be running"
        );

        let killed =
            terminate_active_local_exec_sessions_for_agent_sessions(&[agent_session_id]).await;
        assert_eq!(killed, 1);

        wait_until_process_exits(child_pid).await;
        assert!(!manager.is_session_active(exec_session_id).await);
    }

    #[tokio::test]
    async fn dropped_in_flight_exec_command_terminates_child_process_group() {
        let workspace = tempfile::tempdir().expect("tempdir");
        let pid_file = workspace.path().join("inflight.pid");
        let manager = Arc::new(ExecProcessManager::default());
        let port: Arc<dyn TerminalPort> = Arc::new(TerminalRuntimePort::new(Arc::clone(&manager)));

        let agent_session_id = format!("test-teardown-drop-{}", uuid::Uuid::new_v4());
        let mut context = ToolUseContext::for_tool_listing(
            Some(WorkspaceBinding::new(None, workspace.path().to_path_buf())),
            None,
        );
        context.session_id = Some(agent_session_id.clone());
        context.runtime_handles = context
            .runtime_handles
            .with_terminal_port(Some(Arc::clone(&port)));

        let tool = ExecCommandTool::new();
        let cmd = format!("sleep 60 & echo $! > '{}' ; wait", pid_file.display());
        let input = json!({
            "cmd": cmd,
            "yield_time_ms": 60_000,
        });

        let task = tokio::spawn(async move { tool.call_impl(&input, &context).await });
        let child_pid = wait_for_pid_file(&pid_file).await;
        assert!(
            process_is_alive(child_pid),
            "in-flight child should be running"
        );

        // Abort/drop the in-flight ExecCommand future (simulating turn cancellation).
        task.abort();
        let _ = task.await;

        wait_until_process_exits(child_pid).await;
    }
}
