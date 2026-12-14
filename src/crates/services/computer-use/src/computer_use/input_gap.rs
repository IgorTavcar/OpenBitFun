//! Cooperative human input-gap quiet-period guard (`USER_ACTIVE`).
//!
//! Inspired by DeepSeek Harness (`inputGap`): before performing disruptive
//! foreground actions (`activate_app` or global foreground seat input), check
//! whether the human is actively using the keyboard or mouse. If active, wait
//! cooperatively (cancellable immediately on user Stop via
//! `control_session::wait`) until a quiet window opens; if the human remains
//! active past the budget, abort with `[USER_ACTIVE]` and zero side effects.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Recorded Unix-ms timestamp of the agent's own most recent foreground input,
/// so rapid chained foreground actions by the agent do not self-trigger
/// `[USER_ACTIVE]`.
static LAST_AGENT_FOREGROUND_INPUT_MS: AtomicU64 = AtomicU64::new(0);

/// Grace window (ms) around our own synthetic foreground input events.
const SELF_INPUT_GRACE_MS: u64 = 180;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InputGapKind {
    /// Window focus steal (`activate_app`): requires a longer quiet gap.
    Activate,
    /// Foreground seat pointer/keyboard input (`click`, `type_text`, `key_chord`, `drag`, `scroll`).
    ForegroundInput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct InputGapPolicy {
    pub quiet_ms: u64,
    pub max_wait_ms: u64,
    pub poll_ms: u64,
}

impl InputGapKind {
    pub(crate) const fn policy(self) -> InputGapPolicy {
        match self {
            Self::Activate => InputGapPolicy {
                quiet_ms: 1_000,
                max_wait_ms: 4_000,
                poll_ms: 50,
            },
            Self::ForegroundInput => InputGapPolicy {
                quiet_ms: 500,
                max_wait_ms: 1_000,
                poll_ms: 50,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InputGapDecision {
    Ready,
    Wait(u64),
    UserActive,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Record that the agent just dispatched synthetic foreground input so the next
/// quiet-period probe does not mistake our own event for human activity.
pub(crate) fn record_agent_foreground_input() {
    LAST_AGENT_FOREGROUND_INPUT_MS.store(now_epoch_ms(), Ordering::Release);
}

/// Pure decision engine for the quiet-period guard.
pub(crate) fn evaluate_input_gap(
    os_idle_ms: u64,
    elapsed_ms: u64,
    policy: InputGapPolicy,
    now_ms: u64,
    last_agent_input_ms: u64,
) -> InputGapDecision {
    // If the OS reports a very recent HID event whose timestamp falls right
    // around our own synthetic foreground post, treat it as agent-generated.
    let last_event_ms = now_ms.saturating_sub(os_idle_ms);
    if last_agent_input_ms > 0 && last_event_ms.abs_diff(last_agent_input_ms) <= SELF_INPUT_GRACE_MS
    {
        return InputGapDecision::Ready;
    }

    if os_idle_ms >= policy.quiet_ms {
        return InputGapDecision::Ready;
    }

    let remaining_budget = policy.max_wait_ms.saturating_sub(elapsed_ms);
    let needed = policy.quiet_ms.saturating_sub(os_idle_ms);
    if remaining_budget == 0 || needed > remaining_budget {
        // Even if the user stopped right now, the quiet window cannot finish
        // within our remaining wait budget — fail fast with zero side effects.
        return InputGapDecision::UserActive;
    }

    InputGapDecision::Wait(needed.min(policy.poll_ms).min(remaining_budget).max(1))
}

/// Query OS-wide HID idle duration in milliseconds, or `None` on platforms
/// where global idle time is intentionally unavailable (e.g. Wayland).
fn query_os_idle_ms() -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        // kCGEventSourceStateHIDSystemState = 1, kCGAnyInputEventType = ~0u32
        extern "C" {
            fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
        }
        let secs = unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) };
        if secs.is_finite() && secs >= 0.0 {
            return Some((secs * 1000.0).min(u64::MAX as f64) as u64);
        }
        None
    }
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
        extern "system" {
            fn GetTickCount() -> u32;
        }
        let mut lii = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        let ok = unsafe { GetLastInputInfo(&mut lii) }.as_bool();
        if !ok {
            return None;
        }
        let now_ticks = unsafe { GetTickCount() };
        return Some(u64::from(now_ticks.wrapping_sub(lii.dwTime)));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// Wait cooperatively until the human has been idle for `kind.policy().quiet_ms`,
/// cancelling immediately on control Stop/rebind. Returns `[USER_ACTIVE]` with
/// zero side effects if the user stays active beyond `max_wait_ms`.
pub(crate) async fn wait_for_quiet_period(kind: InputGapKind) -> Result<(), String> {
    let policy = kind.policy();
    let started = std::time::Instant::now();
    loop {
        let Some(idle_ms) = query_os_idle_ms() else {
            return Ok(());
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let now_ms = now_epoch_ms();
        let last_agent = LAST_AGENT_FOREGROUND_INPUT_MS.load(Ordering::Acquire);
        match evaluate_input_gap(idle_ms, elapsed_ms, policy, now_ms, last_agent) {
            InputGapDecision::Ready => return Ok(()),
            InputGapDecision::Wait(slice_ms) => {
                crate::computer_use::control_session::wait(slice_ms).await?;
            }
            InputGapDecision::UserActive => {
                return Err(format!(
                    "[USER_ACTIVE] Human keyboard/mouse activity detected (idle {idle_ms}ms < required {}ms); deferred foreground action without side effects. Prefer background app_* actions or retry once the user pauses.",
                    policy.quiet_ms
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admits_immediately_when_idle_exceeds_quiet_threshold() {
        let policy = InputGapKind::ForegroundInput.policy();
        assert_eq!(
            evaluate_input_gap(600, 0, policy, 10_000, 0),
            InputGapDecision::Ready
        );
    }

    #[test]
    fn waits_when_busy_and_rejects_once_quiet_window_cannot_fit_in_budget() {
        let policy = InputGapKind::ForegroundInput.policy(); // quiet 500, max 1000
        assert_eq!(
            evaluate_input_gap(100, 0, policy, 10_000, 0),
            InputGapDecision::Wait(50)
        );
        // At elapsed=600ms, remaining=400ms < needed=450ms -> fail fast with UserActive!
        assert_eq!(
            evaluate_input_gap(50, 600, policy, 10_600, 0),
            InputGapDecision::UserActive
        );
        // At elapsed=600ms, if user already idle 200ms (needed 300ms <= remaining 400ms), still waits.
        assert_eq!(
            evaluate_input_gap(200, 600, policy, 10_600, 0),
            InputGapDecision::Wait(50)
        );
    }

    #[test]
    fn masks_agent_own_recent_foreground_input_without_masking_later_human_input() {
        let policy = InputGapKind::ForegroundInput.policy();
        // Agent posted at t=10_000; OS reports idle 40ms at t=10_050 (event at 10_010, diff=10ms <= 180ms).
        assert_eq!(
            evaluate_input_gap(40, 0, policy, 10_050, 10_000),
            InputGapDecision::Ready
        );
        // Human moves mouse at t=10_400; OS reports idle 20ms at t=10_420 (event at 10_400, diff=400ms > 180ms).
        assert_eq!(
            evaluate_input_gap(20, 0, policy, 10_420, 10_000),
            InputGapDecision::Wait(50)
        );
    }
}
