//! The single app-input executor: a validated program, ordered receipts and one observation.
//! Never retries a submitted step; a new model decision starts a new program.
use crate::agentic::tools::computer_use_host::{
    AppInputAction, AppInputSettle, AppInputSettlePolicy, AppInputSettleStatus, AppSelector,
    AppStateReadOptions, AppStateSnapshot, AppWindowInfo, ComputerScreenshot, ComputerUseHost,
    ControlSnapshot,
};
use crate::agentic::tools::framework::ToolUseContext;
use crate::util::elapsed_ms_u64;
use log::debug;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Instant;

pub(super) struct ProgramObservation {
    pub receipt: Value,
    pub snapshot: Option<AppStateSnapshot>,
    pub frame: Option<ComputerScreenshot>,
}

pub(super) const FRAME_FEEDBACK: &str = "window-frame-feedback-v1";

/// Return on the first repaint, including on continuously animating windows.
/// This budget covers only the repaint signal. Native capture still enforces
/// its own freshness barrier and may take longer.
const FIRST_REPAINT: AppInputSettlePolicy = AppInputSettlePolicy {
    quiet_ms: 0,
    first_change_ms: 100,
    max_ms: 100,
};

pub(super) enum Feedback {
    Full(AppStateReadOptions),
    Frame,
}

/// Require both the explicit capability and an actual window-scoped binding.
pub(super) fn frame_available(host: &dyn ComputerUseHost, control: &ControlSnapshot) -> bool {
    control.supported
        && control.state == "active"
        && control.target.is_some()
        && control.capabilities.iter().any(|cap| cap == FRAME_FEEDBACK)
        && host.capture_scope() == Some("window")
}

/// Check structural target errors before the first mutation. Native providers
/// still validate current window bounds, retained identities and screenshot IDs.
pub(super) fn validate_step(step: &AppInputAction) -> Result<(), String> {
    step.validate()
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) async fn execute(
    host: &dyn ComputerUseHost,
    app: AppSelector,
    steps: Vec<AppInputAction>,
    context: Option<&ToolUseContext>,
    include_image: bool,
) -> ProgramObservation {
    let read_options = AppStateReadOptions {
        include_image,
        ..AppStateReadOptions::default()
    };
    execute_with_options(host, app, steps, context, Feedback::Full(read_options)).await
}

pub(super) async fn execute_with_options(
    host: &dyn ComputerUseHost,
    app: AppSelector,
    steps: Vec<AppInputAction>,
    context: Option<&ToolUseContext>,
    feedback_mode: Feedback,
) -> ProgramObservation {
    let initial_control = host.control_snapshot();
    let frame_only = matches!(feedback_mode, Feedback::Frame);
    let started = Instant::now();
    let can_continue = || {
        same_active_control(&initial_control, &host.control_snapshot())
            && (!frame_only || frame_available(host, &initial_control))
            && !context
                .and_then(ToolUseContext::cancellation_token)
                .is_some_and(|token| token.is_cancelled())
    };
    // A wait cannot open windows. Avoid a desktop-wide inventory for a pure
    // wait or a request that has already lost its control lease.
    let windows_before = if !frame_only
        && steps
            .iter()
            .any(|step| !matches!(step, AppInputAction::Wait { .. }))
        && can_continue()
    {
        live_windows(host, context).await.map(|windows| {
            windows
                .into_iter()
                .map(|window| (window.pid, window.window_id))
                .collect::<HashSet<_>>()
        })
    } else {
        None
    };
    let preflight_ms = elapsed_ms_u64(started);
    let requested = steps.len();
    // Text edits can give feedback as soon as their repaint quiets. Keep the
    // full first-frame budget and the normal policy for navigation, submission,
    // explicit waits and any partially delivered program.
    let edit_only = steps.iter().all(|step| {
        matches!(
            step,
            AppInputAction::TypeText { .. }
                | AppInputAction::SetValue { .. }
                | AppInputAction::SelectText { .. }
        )
    });
    let mut receipts = Vec::new();
    let mut completed = 0;
    let mut interrupted = false;
    let mut input_attempted = false;
    let dispatch_started = Instant::now();
    for (index, step) in steps.into_iter().enumerate() {
        if !can_continue() {
            interrupted = true;
            break;
        }
        let step_started = Instant::now();
        let name = step.name();
        let is_wait = matches!(&step, AppInputAction::Wait { .. });
        // A wait has no side effects and can be interrupted immediately. Native
        // input is allowed to return its receipt; dropping a partially executed
        // native gesture here would lose which input was actually submitted.
        let result = if is_wait {
            if let Some(token) = context.and_then(ToolUseContext::cancellation_token) {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => {
                        interrupted = true;
                        receipts.push(json!({"index":index,"action":name,"status":"cancelled","input_may_have_been_submitted":false,"elapsed_ms":elapsed_ms_u64(step_started)}));
                        break;
                    }
                    result = host.dispatch_app_input(app.clone(), step) => result,
                }
            } else {
                host.dispatch_app_input(app.clone(), step).await
            }
        } else {
            // Even a failed dispatch can have delivered part of a gesture.
            input_attempted = true;
            host.dispatch_app_input(app.clone(), step).await
        };
        match result {
            Ok(()) => {
                completed += 1;
                receipts.push(json!({"index":index,"action":name,"status":"submitted","elapsed_ms":elapsed_ms_u64(step_started)}));
            }
            Err(error) => {
                // A failed step may already have focused/clicked before typing
                // failed. It must never be described as safe to replay.
                receipts.push(json!({"index":index,"action":name,"status":"failed","input_may_have_been_submitted":!is_wait,"error":error.to_string(),"elapsed_ms":elapsed_ms_u64(step_started)}));
                break;
            }
        }
    }
    let dispatch_ms = elapsed_ms_u64(dispatch_started);
    interrupted |= !can_continue();
    let settle = if !input_attempted {
        AppInputSettle::skipped()
    } else if interrupted {
        AppInputSettle {
            status: AppInputSettleStatus::Interrupted,
            waited_ms: 0,
            changed: None,
            reason: Some("Control was cancelled, stopped or rebound before settling".into()),
        }
    } else {
        let policy = if frame_only {
            FIRST_REPAINT
        } else if edit_only && completed == requested {
            AppInputSettlePolicy {
                quiet_ms: 100,
                ..Default::default()
            }
        } else {
            AppInputSettlePolicy::default()
        };
        settle_after_input(host, app.clone(), context, policy).await
    };
    interrupted |= settle.status == AppInputSettleStatus::Interrupted || !can_continue();
    let mut feedback = if interrupted {
        ProgramFeedback {
            error: Some("CONTROL_CHANGED_DURING_INPUT: No observation was taken after control stopped or changed scope. Submitted inputs were not replayed.".into()),
            ..Default::default()
        }
    } else if let Feedback::Full(read_options) = feedback_mode {
        read_feedback(
            host,
            &app,
            context,
            read_options,
            windows_before.filter(|_| input_attempted),
            &can_continue,
        )
        .await
    } else {
        read_frame(host, &can_continue).await
    };
    // The inventory can finish later than the capture. Fence both results
    // together, including titles from windows outside the original process.
    if !interrupted && !can_continue() {
        interrupted = true;
        feedback.snapshot = None;
        feedback.frame = None;
        feedback.opened.clear();
        feedback.error = Some(CONTROL_CHANGED_DURING_OBSERVATION.into());
    }
    let elapsed_ms = elapsed_ms_u64(started);
    let status = if interrupted {
        "cancelled"
    } else if completed == requested {
        "submitted"
    } else {
        "partial"
    };
    debug!(
        "Computer Use program tool_call_id={:?} generation={} target_revision={} status={status} steps={completed}/{requested} preflight_ms={preflight_ms} dispatch_ms={dispatch_ms} settle_ms={} observation_ms={} discovery_ms={} elapsed_ms={elapsed_ms}",
        context.and_then(|ctx| ctx.tool_call_id.as_deref()), initial_control.generation, initial_control.target_revision,
        settle.waited_ms, feedback.observation_ms, feedback.discovery_ms,
    );
    let mut receipt = json!({
        "action":"app_batch", "target_app":app,
        "status":status,
        "requested_steps":requested,"completed_steps":completed,"steps":receipts,
        "observation_error":feedback.error,"elapsed_ms":elapsed_ms,
        "preflight_elapsed_ms":preflight_ms, "dispatch_elapsed_ms":dispatch_ms,
        "observation_elapsed_ms":feedback.observation_ms, "window_discovery_elapsed_ms":feedback.discovery_ms,
    });
    if frame_only {
        // A zero quiet interval means "first repaint", never "UI stable".
        let signal = match (settle.status, settle.changed) {
            (AppInputSettleStatus::Interrupted, _) => "interrupted",
            (AppInputSettleStatus::Unavailable, _) => "unavailable",
            (AppInputSettleStatus::Skipped, _) => "skipped",
            (_, Some(true)) => "repaint",
            _ => "timeout",
        };
        receipt["feedback"] = json!("frame");
        receipt["frame_wait"] = json!({"signal": signal, "waited_ms":settle.waited_ms});
        receipt["verification"] = json!("Provisional window frame. Check visible progress. For missing evidence observe again, never replay uncertain input. AX and window lists were not refreshed.");
    } else {
        receipt["settle"] = json!(settle);
        receipt["verification"] = json!("Submission is not proof of task completion. Inspect the final observation; never replay the whole batch to repair a failed step or observation. Unattempted steps were not executed.");
    }
    if !feedback.opened.is_empty() {
        receipt["opened_windows"] = json!(feedback.opened);
        receipt["opened_windows_hint"] = json!("These top-level windows appeared on screen while this input was processed, possibly in another process (an app helper, a dialog service or a launched application). The observation above is still the bound window. If the task continues in one of them, observe it with get_app_state app:{pid,window_id}; nothing was selected automatically.");
    }
    ProgramObservation {
        receipt,
        snapshot: feedback.snapshot,
        frame: feedback.frame,
    }
}

#[derive(Default)]
struct ProgramFeedback {
    snapshot: Option<AppStateSnapshot>,
    frame: Option<ComputerScreenshot>,
    error: Option<String>,
    opened: Vec<AppWindowInfo>,
    observation_ms: u64,
    discovery_ms: u64,
}

/// One capture per decision. A failed frame is an observation failure only.
/// Never retry the gesture, escalate capture scope, or publish late pixels.
async fn read_frame(
    host: &dyn ComputerUseHost,
    can_continue: impl Fn() -> bool,
) -> ProgramFeedback {
    let started = Instant::now();
    let mut feedback = ProgramFeedback::default();
    if !can_continue() {
        feedback.error = Some(CONTROL_CHANGED_DURING_OBSERVATION.into());
    } else {
        match host.capture_window_frame().await {
            Ok(shot) => feedback.frame = Some(shot),
            Err(error) => feedback.error = Some(format!("[CAPTURE_UNAVAILABLE] {error}. Observe the bound app with get_app_state before deciding what remains.")),
        }
    }
    feedback.observation_ms = elapsed_ms_u64(started);
    feedback
}

/// Both reads run under the action lease. Filter new windows against captured
/// popups only after both complete. Neither read submits any input.
async fn read_feedback(
    host: &dyn ComputerUseHost,
    app: &AppSelector,
    context: Option<&ToolUseContext>,
    read_options: AppStateReadOptions,
    before: Option<HashSet<(i32, u64)>>,
    can_continue: impl Fn() -> bool,
) -> ProgramFeedback {
    let observe = async {
        if !can_continue() {
            return ProgramFeedback::default();
        }
        let started = Instant::now();
        let (snapshot, error) =
            observe_after_input_with_options(host, app.clone(), context, read_options).await;
        ProgramFeedback {
            snapshot,
            error,
            observation_ms: elapsed_ms_u64(started),
            ..Default::default()
        }
    };
    let Some(before) = before else {
        return observe.await;
    };
    let discover = async {
        if !can_continue() {
            return (None, 0);
        }
        let started = Instant::now();
        (live_windows(host, context).await, elapsed_ms_u64(started))
    };
    let (mut feedback, (after, discovery_ms)) = tokio::join!(observe, discover);
    feedback.discovery_ms = discovery_ms;
    if let Some(after) = after {
        feedback.opened = opened_windows(after, &before, app, feedback.snapshot.as_ref());
    }
    feedback
}

/// Bound for the windows reported as opened by one input program.
const MAX_OPENED_WINDOWS: usize = 6;

/// On-screen top-level windows, or `None` when the host has no window
/// discovery. A failed inventory only disables the opened-window report.
async fn live_windows(
    host: &dyn ComputerUseHost,
    context: Option<&ToolUseContext>,
) -> Option<Vec<AppWindowInfo>> {
    let mut windows = if let Some(token) = context.and_then(ToolUseContext::cancellation_token) {
        tokio::select! {
            biased;
            _ = token.cancelled() => return None,
            result = host.list_windows(None) => result.ok()?,
        }
    } else {
        host.list_windows(None).await.ok()?
    };
    windows.retain(|window| window.is_on_screen != Some(false));
    Some(windows)
}

/// Windows that became visible during the input, across processes: a click
/// often opens its result in a helper process or another application. The
/// bound window, its own popups and this host's overlays are not reported.
fn opened_windows(
    mut windows: Vec<AppWindowInfo>,
    before: &HashSet<(i32, u64)>,
    app: &AppSelector,
    snapshot: Option<&AppStateSnapshot>,
) -> Vec<AppWindowInfo> {
    let own_pid = i32::try_from(std::process::id()).unwrap_or_default();
    let auxiliary: HashSet<u64> = snapshot
        .and_then(|snapshot| snapshot.screenshot.as_ref())
        .map(|shot| shot.auxiliary_windows.iter().map(|w| w.window_id).collect())
        .unwrap_or_default();
    windows.retain(|window| {
        !before.contains(&(window.pid, window.window_id))
            && window.pid != own_pid
            && Some(window.window_id) != app.window_id
            && !auxiliary.contains(&window.window_id)
    });
    AppWindowInfo::sort_for_discovery(&mut windows);
    windows.truncate(MAX_OPENED_WINDOWS);
    windows
}

/// Settling only waits for pixels and is safe to abandon on cancellation; a
/// host failure degrades to an unavailable report instead of failing the batch.
async fn settle_after_input(
    host: &dyn ComputerUseHost,
    app: AppSelector,
    context: Option<&ToolUseContext>,
    policy: AppInputSettlePolicy,
) -> AppInputSettle {
    let started = Instant::now();
    let result = if let Some(token) = context.and_then(ToolUseContext::cancellation_token) {
        tokio::select! {
            biased;
            _ = token.cancelled() => {
                return AppInputSettle {
                    status: AppInputSettleStatus::Interrupted,
                    waited_ms: elapsed_ms_u64(started),
                    changed: None,
                    reason: Some("Cancelled while waiting for the window to settle".into()),
                };
            }
            result = host.settle_after_input(app, policy) => result,
        }
    } else {
        host.settle_after_input(app, policy).await
    };
    result.unwrap_or_else(|error| AppInputSettle {
        status: AppInputSettleStatus::Unavailable,
        waited_ms: elapsed_ms_u64(started),
        changed: None,
        reason: Some(error.to_string()),
    })
}

/// A recovery read must preserve cancellation and native Stop Sharing. It never
/// resubmits input, even when the preceding action failed after partial delivery.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) async fn observe_after_input(
    host: &dyn ComputerUseHost,
    app: AppSelector,
    context: Option<&ToolUseContext>,
    include_image: bool,
) -> (Option<AppStateSnapshot>, Option<String>) {
    let read_options = AppStateReadOptions {
        include_image,
        ..AppStateReadOptions::default()
    };
    observe_after_input_with_options(host, app, context, read_options).await
}

const CONTROL_CHANGED_DURING_OBSERVATION: &str = "CONTROL_CHANGED_DURING_OBSERVATION: The observation was discarded because control was cancelled, stopped, or rebound. Submitted inputs were not replayed.";

pub(super) async fn observe_after_input_with_options(
    host: &dyn ComputerUseHost,
    app: AppSelector,
    context: Option<&ToolUseContext>,
    read_options: AppStateReadOptions,
) -> (Option<AppStateSnapshot>, Option<String>) {
    let include_image = read_options.include_image;
    let cancelled = context
        .and_then(ToolUseContext::cancellation_token)
        .is_some_and(|token| token.is_cancelled());
    let state = host.control_snapshot();
    if cancelled || (state.supported && state.state != "active") {
        return (
            None,
            Some("Control was cancelled or stopped; no new observation was taken".into()),
        );
    }
    let observation = host
        .get_app_state_with_read_options(app, read_options)
        .await;
    // A read can outlive Stop Sharing, cancellation, or a new control generation.
    // Never attach pixels from an observation that lost its control scope while
    // awaiting the host, even if that host completed the capture successfully.
    let cancelled = context
        .and_then(ToolUseContext::cancellation_token)
        .is_some_and(|token| token.is_cancelled());
    if cancelled || !same_active_control(&state, &host.control_snapshot()) {
        return (None, Some(CONTROL_CHANGED_DURING_OBSERVATION.into()));
    }
    match observation {
        Ok(snapshot) => {
            let error = (include_image && snapshot.screenshot.is_none()).then(|| {
                "[CAPTURE_UNAVAILABLE] Accessibility observation succeeded but the requested image is unavailable. Inspect tree_text for the native capture reason; use include_image=false if AX is sufficient. Missing pixels do not establish input failure and do not authorize replay.".into()
            });
            (Some(snapshot), error)
        }
        Err(error) => (None, Some(error.to_string())),
    }
}

pub(super) fn same_active_control(before: &ControlSnapshot, after: &ControlSnapshot) -> bool {
    if !before.supported {
        return !after.supported;
    }
    after.supported
        && after.state == "active"
        && after.generation == before.generation
        && after.owner == before.owner
        && after.mode == before.mode
        && after.target == before.target
        && after.target_revision == before.target_revision
}
