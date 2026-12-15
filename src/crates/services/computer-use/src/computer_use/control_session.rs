//! Desktop GUI resource admission. Runtime remains the task/permission owner.
use openbitfun_agent_tools::computer_use_control::{
    ControlActionPolicy, ControlClick, ControlMode, ControlPointer, ControlSnapshot,
    ObservationScope,
};
use openbitfun_agent_tools::computer_use_host::ComputerUseActionLease;
use std::cell::Cell;
use std::sync::{Mutex, OnceLock};

#[path = "control_session/admission.rs"]
mod admission;
#[path = "control_session/sharing.rs"]
mod sharing;
use admission::Admission;
pub(crate) use admission::ControlToken;
#[cfg(target_os = "macos")]
pub(crate) use sharing::shared_target_allowed;
pub(crate) use sharing::{
    acquire_shared, begin_share, finish_share, grant_preference_result, shared_process,
};
pub use sharing::{request_share, set_share_control};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Executor {
    Task(tokio::task::Id),
    Thread(std::thread::ThreadId),
}
fn executor() -> Executor {
    tokio::task::try_id()
        .map(Executor::Task)
        .unwrap_or_else(|| Executor::Thread(std::thread::current().id()))
}

thread_local! { static TOKEN: Cell<Option<ControlToken>> = const { Cell::new(None) }; }

#[derive(Default)]
struct Resource {
    admission: Admission<Executor>,
    preview: Option<ControlPreview>,
    // One action may publish several frames. Action sequence alone cannot
    // distinguish those frames, or tell a client when a capture has finished.
    preview_revision: u64,
    process: Option<super::process_identity::ProcessIdentity>,
}
static RESOURCE: OnceLock<Mutex<Resource>> = OnceLock::new();
static NATIVE_CLEANUP: Mutex<()> = Mutex::new(());
static SCOPE_CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();
fn resource() -> &'static Mutex<Resource> {
    RESOURCE.get_or_init(|| Mutex::new(Resource::default()))
}
fn locked() -> Result<std::sync::MutexGuard<'static, Resource>, String> {
    resource()
        .lock()
        .map_err(|_| "[CONTROL_FAILED] Control resource lock poisoned".into())
}
fn active(r: &Resource) -> bool {
    r.admission.active()
}
fn token_for(r: &Resource) -> ControlToken {
    r.admission.token(executor())
}
fn matches_token(r: &Resource, token: ControlToken) -> bool {
    r.admission.matches_token(token)
}
fn check_context(r: &Resource) -> Result<(), String> {
    r.admission.check_observer(executor(), TOKEN.get())?;
    if let Some(process) = &r.process {
        process.validate()?;
    }
    Ok(())
}

/// Captured before crossing an async/native boundary; never mint a replacement
/// scope after the work completes.
pub(crate) fn observation_scope() -> Result<ObservationScope, String> {
    let r = locked()?;
    check_context(&r)?;
    Ok(ObservationScope::from_control(&r.admission.snapshot))
}
pub(crate) fn validate_observation_scope(scope: &ObservationScope) -> Result<(), String> {
    let r = locked()?;
    check_context(&r)?;
    if *scope != ObservationScope::from_control(&r.admission.snapshot) {
        return Err("[CONTROL_STALE] Observation belongs to a stopped or rebound target".into());
    }
    Ok(())
}
pub(crate) fn capture_token() -> Result<ControlToken, String> {
    let r = locked()?;
    check_context(&r)?;
    Ok(TOKEN.get().unwrap_or_else(|| token_for(&r)))
}
pub(crate) fn with_token<T>(token: ControlToken, f: impl FnOnce() -> T) -> T {
    struct Reset(Option<ControlToken>);
    impl Drop for Reset {
        fn drop(&mut self) {
            TOKEN.set(self.0);
        }
    }
    let _reset = Reset(TOKEN.replace(Some(token)));
    f()
}
/// Drop-in replacement for host blocking operations. Stale workers never gain
/// the authority of a later task just because its global busy flag is true.
pub(crate) fn dispatch_token() -> ControlToken {
    capture_token().unwrap_or(ControlToken::invalid())
}
pub(crate) fn spawn_blocking<F, R>(f: F) -> tokio::task::JoinHandle<R>
where
    F: FnOnce() -> R + Send + 'static,
    R: Send + 'static,
{
    let token = dispatch_token();
    tokio::task::spawn_blocking(move || with_token(token, f))
}

async fn wait_with_scope_check(
    changed: &tokio::sync::Notify,
    duration: std::time::Duration,
    check: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let timer = tokio::time::sleep(duration);
    tokio::pin!(timer);
    loop {
        let notification = changed.notified();
        tokio::pin!(notification);
        // Register before reading scope, so Stop cannot fall between the
        // validity check and notification subscription.
        notification.as_mut().enable();
        check()?;
        tokio::select! {
            biased;
            _ = &mut notification => {},
            _ = &mut timer => return check(),
        }
    }
}

pub(crate) async fn wait(ms: u64) -> Result<(), String> {
    let token = capture_token()?;
    let scope = observation_scope()?;
    wait_with_scope_check(&SCOPE_CHANGED, std::time::Duration::from_millis(ms), || {
        let r = locked()?;
        check_context(&r)?;
        if !matches_token(&r, token)
            || ObservationScope::from_control(&r.admission.snapshot) != scope
        {
            return Err("[CONTROL_STALE] Control changed during wait".into());
        }
        Ok(())
    })
    .await
}

fn projected(r: &Resource) -> ControlSnapshot {
    let mut s = r.admission.snapshot.clone();
    s.supported = true;
    s.capabilities = vec![
        "control-session-v1".into(),
        "agent-directed-control-v1".into(),
        "stop-control".into(),
        "action-feedback".into(),
        "observation-scope-v1".into(),
        "observation-id-v1".into(),
        "app-sharing-v1".into(),
        "permission-requests-v1".into(),
        "ax-tree-diff-v1".into(),
        "rel-xy-v1".into(),
        "app-semantic-actions-v1".into(),
    ];
    // Backend routes, not a claim that every control implements them. These
    // facts let the agent plan before sending unsupported canvas operations.
    #[cfg(target_os = "macos")]
    s.capabilities.extend(
        [
            "window-capture",
            "window-target-v1",
            "window-frame-feedback-v1",
            "activate-app-v1",
            "show-window-v1",
            "app-zoom-v1",
            "background-ax-semantic-input",
            "background-directed-keyboard",
            "background-directed-scroll",
            "background-window-directed-input",
            "foreground-raw-pointer",
        ]
        .map(str::to_owned),
    );
    #[cfg(target_os = "windows")]
    s.capabilities.extend(
        [
            "window-capture",
            "window-target-v1",
            "window-frame-feedback-v1",
            "activate-app-v1",
            "show-window-v1",
            "app-zoom-v1",
            "background-uia-semantic-input",
            "background-window-messages",
            "background-image-scroll-v1",
            "foreground-only-key-chords-v1",
            "foreground-seat-input",
        ]
        .map(str::to_owned),
    );
    #[cfg(target_os = "linux")]
    s.capabilities.extend(
        [
            "portal-capture",
            "app-zoom-v1",
            "background-atspi-semantic-input",
            "foreground-portal-seat-input",
        ]
        .map(str::to_owned),
    );
    if s.state.is_empty() {
        s.state = "idle".into();
    }
    s
}
pub fn snapshot() -> ControlSnapshot {
    locked()
        .map(|r| projected(&r))
        .unwrap_or_else(|e| ControlSnapshot {
            state: "failed".into(),
            reason: Some(e),
            ..Default::default()
        })
}

/// Idle observers wait on resource transitions instead of repeatedly reading
/// the same status. Registration precedes the snapshot read to close the race
/// with Start, Stop and a new sharing request.
pub async fn snapshot_after(generation: u64, state: &str) -> ControlSnapshot {
    wait_for_snapshot_change(&SCOPE_CHANGED, generation, state, snapshot).await
}

async fn wait_for_snapshot_change(
    changed: &tokio::sync::Notify,
    generation: u64,
    state: &str,
    read: impl Fn() -> ControlSnapshot,
) -> ControlSnapshot {
    let timeout = tokio::time::sleep(std::time::Duration::from_secs(5));
    tokio::pin!(timeout);
    loop {
        let notification = changed.notified();
        tokio::pin!(notification);
        notification.as_mut().enable();
        let current = read();
        if current.generation != generation
            || current.state != state
            || matches!(
                current.state.as_str(),
                "active" | "starting" | "awaiting_share"
            )
        {
            return current;
        }
        tokio::select! {
            _ = notification => {},
            _ = &mut timeout => return read(),
        }
    }
}

#[cfg(test)]
pub(crate) fn start(owner: &str, mode: ControlMode) -> Result<ControlSnapshot, String> {
    start_for_turn(owner, None, mode)
}
pub(crate) fn start_for_turn(
    owner: &str,
    turn: Option<&str>,
    mode: ControlMode,
) -> Result<ControlSnapshot, String> {
    let generation = {
        let mut r = locked()?;
        let generation = r.admission.begin_start_for_turn(owner, turn, mode)?;
        r.preview = None;
        r.process = None;
        SCOPE_CHANGED.notify_waiters();
        generation
    };
    stop_native(generation)?;
    let mut r = locked()?;
    r.admission.finish_start(generation)?;
    Ok(projected(&r))
}
fn revoke(r: &mut Resource, reason: &str) -> u64 {
    SCOPE_CHANGED.notify_waiters();
    r.preview = None;
    r.process = None;
    r.admission.revoke(reason)
}
fn finish_cleanup(r: &mut Resource, ticket: u64) {
    r.admission.finish_cleanup(ticket);
}
pub fn stop(owner: Option<&str>, reason: &str) -> Result<ControlSnapshot, String> {
    stop_checked(owner, None, reason)
}
pub fn stop_checked(
    owner: Option<&str>,
    generation: Option<u64>,
    reason: &str,
) -> Result<ControlSnapshot, String> {
    let ticket = {
        let mut r = locked()?;
        let Some(ticket) = r.admission.request_stop(owner, generation, reason)? else {
            return Ok(projected(&r));
        };
        r.preview = None;
        r.process = None;
        SCOPE_CHANGED.notify_waiters();
        ticket
    };
    stop_native(ticket)?;
    let mut r = locked()?;
    finish_cleanup(&mut r, ticket);
    Ok(projected(&r))
}
fn cleanup_async(ticket: u64) {
    std::thread::spawn(move || {
        if stop_native(ticket).is_err() {
            return;
        }
        if let Ok(mut r) = locked() {
            finish_cleanup(&mut r, ticket);
        }
    });
}
/// Native delegates pass the identity captured when their stream was created.
/// Never call an unscoped "stop current" from a delayed native callback.
#[cfg(target_os = "linux")]
pub(crate) fn native_stopped_generation(generation: u64, reason: &str) {
    native_stopped_inner(generation, None, None, reason);
}
pub(crate) fn native_stopped_target(generation: u64, revision: u64, target: &str, reason: &str) {
    native_stopped_inner(generation, Some(revision), Some(target), reason);
}
fn revoke_native(
    r: &mut Resource,
    generation: u64,
    revision: Option<u64>,
    target: Option<&str>,
    reason: &str,
) -> Option<u64> {
    if r.admission.snapshot.generation != generation
        || !active(r)
        || revision.is_some_and(|revision| r.admission.snapshot.target_revision != revision)
        || target.is_some_and(|target| r.admission.snapshot.target.as_deref() != Some(target))
    {
        return None;
    }
    Some(revoke(r, reason))
}
fn native_stopped_inner(
    generation: u64,
    revision: Option<u64>,
    target: Option<&str>,
    reason: &str,
) {
    let ticket = locked()
        .ok()
        .and_then(|mut r| revoke_native(&mut r, generation, revision, target, reason));
    if let Some(ticket) = ticket {
        cleanup_async(ticket);
    }
}
pub(crate) fn capture_allowed() -> Result<(), String> {
    check_context(&*locked()?)
}
pub(crate) fn record_background_observation(
    scope: &ObservationScope,
    evidence: openbitfun_agent_tools::computer_use_control::BackgroundObservation,
) {
    if let Ok(mut r) = locked() {
        if active(&r) && ObservationScope::from_control(&r.admission.snapshot) == *scope {
            r.admission.snapshot.background_observation = Some(evidence);
        }
    }
}
pub(crate) fn input_allowed() -> Result<(), String> {
    let r = locked()?;
    check_context(&r)?;
    r.admission
        .check_input(TOKEN.get().unwrap_or_else(|| token_for(&r)))
}
pub(crate) fn foreground_allowed() -> Result<(), String> {
    input_allowed()?;
    let r = locked()?;
    if r.admission.snapshot.mode != ControlMode::Foreground {
        return Err(admission::foreground_required(
            r.admission.snapshot.action.as_deref(),
        ));
    }
    Ok(())
}
pub(crate) fn bind_target(target: String) -> Result<(), String> {
    let mut r = locked()?;
    check_context(&r)?;
    let changed = r.admission.bind(target)?;
    if changed {
        SCOPE_CHANGED.notify_waiters();
        r.preview = None;
    }
    drop(r);
    if changed {
        #[cfg(target_os = "macos")]
        {
            super::macos_input_focus::stop();
            super::macos_capture::hide_pointer();
        }
        #[cfg(target_os = "windows")]
        super::windows_pointer_feedback::hide_pointer();
    }
    Ok(())
}
/// Rejects a window that window-only sharing does not admit, without binding
/// it, so foreground recovery can check before changing a window's state.
pub(crate) fn target_admissible(target: &str) -> Result<(), String> {
    let r = locked()?;
    check_context(&r)?;
    if r.admission
        .snapshot
        .sharing
        .as_ref()
        .is_some_and(|sharing| {
            sharing.phase != openbitfun_agent_tools::computer_use_control::SharingPhase::Selecting
        })
    {
        r.admission.shared_target_allowed(target)?;
    }
    Ok(())
}
pub(crate) fn target_allowed(target: &str) -> Result<(), String> {
    let r = locked()?;
    check_context(&r)?;
    if r.admission.snapshot.target.as_deref() != Some(target) {
        return Err(
            "[CONTROL_TARGET_CHANGED] The input target differs from the captured window".into(),
        );
    }
    Ok(())
}

fn is_directed_input(action: &str) -> bool {
    ControlActionPolicy::for_action(action)
        .is_some_and(|policy| policy.target && !policy.foreground && !policy.observation)
}

impl Resource {
    fn record_pointer(&mut self, x: f64, y: f64, click: bool) {
        let snapshot = &mut self.admission.snapshot;
        // OCR can publish a frame while locating the target inside this same
        // lease. Once input lands, only a subsequent capture can show its result.
        if snapshot.action.as_deref().is_some_and(is_directed_input) {
            self.preview = None;
        }
        let occurred_at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let sequence = snapshot
            .pointer
            .as_ref()
            .map_or(1, |p| p.sequence.saturating_add(1));
        let last_click = if click {
            Some(ControlClick {
                x,
                y,
                sequence,
                occurred_at_ms,
            })
        } else {
            snapshot.pointer.as_ref().and_then(|p| p.last_click.clone())
        };
        snapshot.pointer = Some(ControlPointer {
            x,
            y,
            click,
            sequence,
            occurred_at_ms,
            last_click,
        });
    }
}

pub(crate) fn record_pointer(x: f64, y: f64, click: bool) {
    if !x.is_finite() || !y.is_finite() || input_allowed().is_err() {
        return;
    }
    let target = if let Ok(mut r) = locked() {
        if check_context(&r).is_err() || !r.admission.busy {
            return;
        }
        r.record_pointer(x, y, click);
        r.admission.snapshot.target.clone()
    } else {
        return;
    };
    #[cfg(target_os = "macos")]
    {
        let _ = target;
        super::macos_capture::show_pointer(x, y, click);
    }
    #[cfg(target_os = "windows")]
    if let Some(hwnd) = target
        .as_deref()
        .and_then(|t| t.split("/window:").nth(1))
        .and_then(|s| s.parse::<usize>().ok())
    {
        super::windows_pointer_feedback::show_pointer(
            hwnd,
            x.round() as i32,
            y.round() as i32,
            click,
        );
    }
    #[cfg(target_os = "linux")]
    let _ = target;
}
pub fn acquire(owner: &str, action: &str) -> Result<Box<dyn ComputerUseActionLease>, String> {
    acquire_for_turn(owner, None, action)
}
pub(crate) fn acquire_for_turn(
    owner: &str,
    turn: Option<&str>,
    action: &str,
) -> Result<Box<dyn ComputerUseActionLease>, String> {
    let token = admit_action(&mut *locked()?, owner, turn, action, &SCOPE_CHANGED)?;
    Ok(Box::new(Lease {
        token,
        complete: false,
    }))
}
fn admit_action(
    resource: &mut Resource,
    owner: &str,
    turn: Option<&str>,
    action: &str,
    changed: &tokio::sync::Notify,
) -> Result<ControlToken, String> {
    let generation = resource.admission.snapshot.generation;
    let token = resource
        .admission
        .admit_for_turn(owner, turn, action, executor())?;
    // Invalidate only after admission, while holding the resource lock. All
    // directed inputs (including the one-step aliases of app_batch) finish
    // with an observation, which can fail or return AX only. Global pointer
    // and keyboard operations keep the last observed image until a new read.
    let observes_window = matches!(
        action,
        "get_app_state"
            | "screenshot"
            | "describe_screen"
            | "app_wait_for"
            | "activate_app"
            | "build_interactive_view"
            | "build_visual_mark_view"
    ) || (action == "wait" && resource.admission.snapshot.target.is_some());
    if is_directed_input(action) || observes_window {
        resource.preview = None;
    }
    // The first action may implicitly start control without start_control or
    // a bound target. Wake idle observers before native work can block.
    if resource.admission.snapshot.generation != generation {
        changed.notify_waiters();
    }
    Ok(token)
}
struct Lease {
    token: ControlToken,
    complete: bool,
}
impl ComputerUseActionLease for Lease {
    fn complete(&mut self) {
        self.complete = true;
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let ticket = locked().ok().and_then(|mut r| {
            let ticket = r.admission.release(self.token, self.complete);
            if ticket.is_some() {
                r.preview = None;
                SCOPE_CHANGED.notify_waiters();
            }
            ticket
        });
        if let Some(ticket) = ticket {
            cleanup_async(ticket);
        }
    }
}
fn stop_native(ticket: u64) -> Result<(), String> {
    // A cancelled Start and Stop can both enqueue cleanup. Serialize native
    // teardown and recheck the ticket after waiting, so delayed old cleanup
    // cannot stop resources created by a later successful Start.
    let _cleanup = NATIVE_CLEANUP
        .lock()
        .map_err(|_| "[CONTROL_FAILED] Native cleanup lock poisoned".to_string())?;
    if !locked()?.admission.owns_cleanup(ticket) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        super::macos_bg_input::release_held_inputs();
        super::macos_capture::stop_capture();
        super::macos_ax_dump::clear_observations();
        super::macos_input_focus::stop();
        super::macos_capture::hide_pointer();
    }
    #[cfg(target_os = "windows")]
    {
        super::windows_wgc_capture::stop_capture();
        super::windows_ax_ui::clear_observations();
        super::windows_pointer_feedback::hide_pointer();
    }
    #[cfg(target_os = "linux")]
    {
        super::linux_control::stop_session();
        super::linux_control_ax::clear_observations();
    }
    Ok(())
}

#[derive(Clone, serde::Serialize)]
pub struct ControlPreview {
    pub preview_revision: u64,
    pub target: String,
    pub image_base64: String,
    pub mime_type: &'static str,
    pub width: u32,
    pub height: u32,
    pub origin_x: f64,
    pub origin_y: f64,
    pub span_width: f64,
    pub span_height: f64,
    pub generation: u64,
    pub target_revision: u64,
}

/// JPEG made from this capture only. A visual decision can consume it directly
/// without encoding the full-sized frame again or reading the UI preview cache.
#[cfg(any(test, target_os = "macos", target_os = "windows"))]
pub(super) struct WindowJpeg {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

#[cfg(any(test, target_os = "macos", target_os = "windows"))]
pub(super) fn encode_window_preview(bytes: &[u8], width: u32, height: u32) -> Option<WindowJpeg> {
    use image::buffer::ConvertBuffer;
    if width == 0 || height == 0 {
        return None;
    }
    // Borrow native pixels. Avoid copying the whole window before downsizing
    // and never enlarge a small window just to send it back to the model.
    let source = image::ImageBuffer::<image::Rgba<u8>, _>::from_raw(width, height, bytes)?;
    let scale = (1280.0 / f64::from(width)).min(800.0 / f64::from(height));
    let rgb: image::RgbImage = if scale < 1.0 {
        let fit = |n| ((f64::from(n) * scale).round() as u32).max(1);
        image::imageops::thumbnail(&source, fit(width), fit(height)).convert()
    } else {
        source.convert()
    };
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 75)
        .encode_image(&rgb)
        .ok()?;
    Some(WindowJpeg {
        bytes: jpeg,
        width: rgb.width(),
        height: rgb.height(),
    })
}

/// Capture callers pass the identity saved before native work, never retag a
/// late frame with snapshot() after a new task has acquired the device.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn publish_rgba(
    scope: &ObservationScope,
    bytes: &[u8],
    width: u32,
    height: u32,
    bounds: [f64; 4],
) -> Option<WindowJpeg> {
    let jpeg = encode_window_preview(bytes, width, height)?;
    publish_jpeg(scope, &jpeg.bytes, [jpeg.width, jpeg.height], bounds);
    Some(jpeg)
}
pub(crate) fn publish_jpeg(
    scope: &ObservationScope,
    bytes: &[u8],
    dimensions: [u32; 2],
    bounds: [f64; 4],
) {
    use base64::Engine;
    if bounds.iter().any(|v| !v.is_finite()) || bounds[2] <= 0.0 || bounds[3] <= 0.0 {
        return;
    }
    let Some(target) = scope.target.as_ref() else {
        return;
    };
    if dimensions.contains(&0) {
        return;
    }
    let mut frame = ControlPreview {
        preview_revision: 0,
        target: target.clone(),
        image_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        mime_type: "image/jpeg",
        width: dimensions[0],
        height: dimensions[1],
        origin_x: bounds[0],
        origin_y: bounds[1],
        span_width: bounds[2],
        span_height: bounds[3],
        generation: scope.generation,
        target_revision: scope.target_revision,
    };
    if let Ok(mut r) = locked() {
        if check_context(&r).is_ok()
            && ObservationScope::from_control(&r.admission.snapshot) == *scope
        {
            r.preview_revision = r.preview_revision.saturating_add(1);
            frame.preview_revision = r.preview_revision;
            r.preview = Some(frame);
        }
    }
}
fn matching_frame<'a>(
    resource: &'a Resource,
    status: &ControlSnapshot,
) -> Option<&'a ControlPreview> {
    resource.preview.as_ref().filter(|frame| {
        active(resource)
            && frame.generation == status.generation
            && frame.target_revision == status.target_revision
            && Some(&frame.target) == status.target.as_ref()
    })
}

/// Zero means no current frame. Read just the revision for status observers
/// without copying or transferring the JPEG on every status update.
pub fn preview_revision(status: &ControlSnapshot) -> Result<u64, String> {
    Ok(matching_frame(&*locked()?, status).map_or(0, |frame| frame.preview_revision))
}

pub fn preview(generation: u64) -> Result<Option<ControlPreview>, String> {
    let r = locked()?;
    if r.admission.snapshot.generation != generation || !active(&r) {
        return Err("[CONTROL_STALE] Control session changed".into());
    }
    Ok(matching_frame(&r, &r.admission.snapshot).cloned())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn preview_fixture() -> Resource {
        let mut resource = Resource::default();
        let changed = tokio::sync::Notify::new();
        let generation = resource
            .admission
            .begin_start("task", ControlMode::Foreground)
            .unwrap();
        resource.admission.finish_start(generation).unwrap();
        let token = admit_action(&mut resource, "task", None, "screenshot", &changed).unwrap();
        resource.admission.bind("window".into()).unwrap();
        resource.admission.release(token, true);
        let status = projected(&resource);
        resource.preview = Some(ControlPreview {
            preview_revision: 3,
            target: "window".into(),
            image_base64: String::new(),
            mime_type: "image/jpeg",
            width: 1,
            height: 1,
            origin_x: 0.,
            origin_y: 0.,
            span_width: 1.,
            span_height: 1.,
            generation: status.generation,
            target_revision: status.target_revision,
        });
        resource
    }

    #[test]
    fn computer_use_preview_is_scoped_and_cleared_on_reobservation() {
        let mut resource = preview_fixture();
        let mut status = projected(&resource);
        let changed = tokio::sync::Notify::new();
        assert_eq!(
            matching_frame(&resource, &status).unwrap().preview_revision,
            3
        );
        status.target_revision += 1;
        assert!(matching_frame(&resource, &status).is_none());
        admit_action(&mut resource, "task", None, "get_app_state", &changed).unwrap();
        assert!(resource.preview.is_none());
    }

    #[test]
    fn failed_or_ax_only_observation_cannot_reuse_a_previous_actions_preview() {
        let changed = tokio::sync::Notify::new();
        for action in [
            "get_app_state",
            "screenshot",
            "describe_screen",
            "wait",
            "app_wait_for",
            "activate_app",
            "build_interactive_view",
            "build_visual_mark_view",
            "app_batch",
            "app_click",
            "app_type_text",
            "app_key_chord",
            "app_scroll",
            "app_drag",
            "interactive_click",
            "interactive_type_text",
            "interactive_scroll",
            "visual_click",
        ] {
            let mut resource = preview_fixture();
            let scope = ObservationScope::from_control(&projected(&resource));
            let token = admit_action(&mut resource, "task", None, action, &changed).unwrap();
            assert!(resource.preview.is_none(), "{action}");
            // The lease completes normally even when no new image was obtained.
            resource.admission.release(token, true);
            let status = projected(&resource);
            assert!(matching_frame(&resource, &status).is_none(), "{action}");
            assert_eq!(ObservationScope::from_control(&status), scope, "{action}");
            assert!(active(&resource), "{action}");
        }
    }

    #[test]
    fn directed_pointer_discards_ocr_preview_but_keeps_the_post_input_capture() {
        let changed = tokio::sync::Notify::new();
        for action in ["app_click", "app_scroll", "app_type_text", "app_batch"] {
            let mut resource = preview_fixture();
            let mut frame = resource.preview.clone().unwrap();
            let token = admit_action(&mut resource, "task", None, action, &changed).unwrap();
            frame.preview_revision += 1;
            resource.preview = Some(frame.clone());
            resource.record_pointer(1., 2., action != "app_scroll");
            assert!(resource.preview.is_none(), "{action}");
            let pointer = resource.admission.snapshot.pointer.as_ref().unwrap();
            assert_eq!((pointer.x, pointer.y), (1., 2.));
            assert_eq!(pointer.last_click.is_some(), action != "app_scroll");
            if action == "app_batch" {
                // Each step can perform its own OCR lookup before the final read.
                resource.preview = Some(frame.clone());
                resource.record_pointer(3., 4., false);
                assert!(resource.preview.is_none());
            }
            frame.preview_revision += 1;
            resource.preview = Some(frame);
            resource.admission.release(token, true);
            let status = projected(&resource);
            assert_eq!(
                matching_frame(&resource, &status).unwrap().preview_revision,
                5
            );
        }
    }

    #[test]
    fn global_input_and_rejected_reads_keep_the_owners_last_preview() {
        let mut resource = preview_fixture();
        let changed = tokio::sync::Notify::new();
        assert!(admit_action(&mut resource, "other", None, "get_app_state", &changed).is_err());
        for action in [
            "click",
            "click_target",
            "key_chord",
            "type_text",
            "paste",
            "scroll",
            "drag",
        ] {
            let token = admit_action(&mut resource, "task", None, action, &changed).unwrap();
            assert!(admit_action(&mut resource, "task", None, "app_batch", &changed).is_err());
            if matches!(action, "click" | "click_target" | "scroll" | "drag") {
                resource.record_pointer(1., 2., matches!(action, "click" | "click_target"));
            }
            resource.admission.release(token, true);
            let status = projected(&resource);
            assert_eq!(
                matching_frame(&resource, &status).unwrap().preview_revision,
                3,
                "{action}"
            );
        }
    }
    #[tokio::test(start_paused = true)]
    async fn implicit_first_action_wakes_idle_status_without_notifying_later_actions() {
        let changed = tokio::sync::Notify::new();
        let resource = Mutex::new(Resource::default());
        let wait =
            wait_for_snapshot_change(&changed, 0, "idle", || projected(&resource.lock().unwrap()));
        tokio::pin!(wait);
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(std::future::Future::poll(wait.as_mut(), &mut context).is_pending());

        let first = admit_action(
            &mut resource.lock().unwrap(),
            "task",
            None,
            "wait",
            &changed,
        )
        .unwrap();
        let std::task::Poll::Ready(snapshot) =
            std::future::Future::poll(wait.as_mut(), &mut context)
        else {
            panic!("Implicit control must wake status before the five-second timeout");
        };
        assert_eq!(
            (snapshot.generation, snapshot.state.as_str()),
            (1, "active")
        );
        assert_eq!(snapshot.owner.as_deref(), Some("task"));
        assert!(snapshot.target.is_none());
        assert!(resource
            .lock()
            .unwrap()
            .admission
            .release(first, true)
            .is_none());

        let notification = changed.notified();
        tokio::pin!(notification);
        notification.as_mut().enable();
        let next = admit_action(
            &mut resource.lock().unwrap(),
            "task",
            None,
            "wait",
            &changed,
        )
        .unwrap();
        assert!(std::future::Future::poll(notification.as_mut(), &mut context).is_pending());
        assert!(resource
            .lock()
            .unwrap()
            .admission
            .release(next, true)
            .is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn idle_status_wait_wakes_for_control_and_expires_without_polling() {
        let changed = tokio::sync::Notify::new();
        let state = Mutex::new(ControlSnapshot {
            generation: 3,
            state: "idle".into(),
            ..Default::default()
        });
        let read = || state.lock().unwrap().clone();
        let wait = wait_for_snapshot_change(&changed, 3, "idle", read);
        tokio::pin!(wait);
        assert!(std::future::Future::poll(
            wait.as_mut(),
            &mut std::task::Context::from_waker(std::task::Waker::noop())
        )
        .is_pending());
        state.lock().unwrap().state = "awaiting_share".into();
        changed.notify_waiters();
        assert_eq!(wait.await.state, "awaiting_share");

        state.lock().unwrap().state = "stopped".into();
        let wait = wait_for_snapshot_change(&changed, 3, "stopped", read);
        tokio::pin!(wait);
        assert!(std::future::Future::poll(
            wait.as_mut(),
            &mut std::task::Context::from_waker(std::task::Waker::noop())
        )
        .is_pending());
        tokio::time::advance(std::time::Duration::from_secs(5)).await;
        assert_eq!(wait.await.state, "stopped");
    }

    #[tokio::test]
    async fn status_wait_returns_immediately_for_active_or_changed_control() {
        for (generation, state) in [
            (4, "idle"),
            (3, "active"),
            (3, "starting"),
            (3, "awaiting_share"),
        ] {
            let changed = tokio::sync::Notify::new();
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(1),
                wait_for_snapshot_change(&changed, 3, "idle", || ControlSnapshot {
                    generation,
                    state: state.into(),
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
            assert_eq!(
                (result.generation, result.state.as_str()),
                (generation, state)
            );
        }
    }

    #[test]
    fn old_native_stream_cannot_stop_a_return_to_the_same_window() {
        let mut r = Resource::default();
        let generation = r
            .admission
            .begin_start("a", ControlMode::Background)
            .unwrap();
        r.admission.finish_start(generation).unwrap();
        r.admission.bind("window:a".into()).unwrap();
        r.admission.bind("window:b".into()).unwrap();
        r.admission.bind("window:a".into()).unwrap();
        assert!(
            revoke_native(&mut r, generation, Some(1), Some("window:a"), "late close").is_none()
        );
        assert!(active(&r));
        assert!(revoke_native(
            &mut r,
            generation,
            Some(3),
            Some("window:a"),
            "current close"
        )
        .is_some());
    }
    #[test]
    fn native_stop_from_old_stream_cannot_revoke_retargeted_window() {
        let mut r = Resource::default();
        let generation = r
            .admission
            .begin_start("a", ControlMode::Background)
            .unwrap();
        r.admission.finish_start(generation).unwrap();
        r.admission.bind("window:new".into()).unwrap();
        assert!(revoke_native(&mut r, generation, Some(1), Some("window:old"), "closed").is_none());
        assert!(active(&r));
        let ticket =
            revoke_native(&mut r, generation, Some(1), Some("window:new"), "closed").unwrap();
        assert!(!active(&r));
        finish_cleanup(&mut r, ticket);
    }
}

#[cfg(test)]
mod wait_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    #[tokio::test]
    async fn scope_revocation_interrupts_long_wait_without_polling_or_input() {
        let changed = tokio::sync::Notify::new();
        let started = tokio::sync::Notify::new();
        let active = AtomicBool::new(true);
        let waiting = wait_with_scope_check(&changed, std::time::Duration::from_secs(60), || {
            started.notify_one();
            if active.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err("stopped".into())
            }
        });
        let stop = async {
            started.notified().await;
            active.store(false, Ordering::SeqCst);
            changed.notify_waiters();
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            tokio::join!(waiting, stop)
        })
        .await
        .expect("revocation must wake the wait immediately");
        assert_eq!(result.unwrap_err(), "stopped");
    }
}
