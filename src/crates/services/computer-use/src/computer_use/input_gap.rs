//! Cooperative human input-gap quiet-period guard (`USER_ACTIVE`).
//!
//! Wait for activity preceding the observation to quiet down. Input *after*
//! the observation invalidates the pending foreground command even when the
//! user has already paused. Background directed input never consults this gate.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Recorded Unix-ms timestamp of the agent's own most recent foreground input,
/// so rapid chained foreground actions by the agent do not self-trigger
/// `[USER_ACTIVE]`.
static LAST_AGENT_FOREGROUND_INPUT_MS: AtomicU64 = AtomicU64::new(0);

/// A native call can finish some time *after* it posted the last event. Only
/// allow a small timestamp skew in the other direction so a user taking over
/// immediately after a move is not masked for the full grace interval.
const SELF_INPUT_GRACE_MS: u64 = 180;
const POST_DISPATCH_SKEW_MS: u64 = 16;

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
    UserIntervened,
}

pub(crate) const USER_INTERVENED: &str = "[USER_ACTIVE] Keyboard or pointer activity followed the last observation. This foreground input was withheld. Let the user finish, observe the bound window again and decide from its current state. Do not replay earlier steps.";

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
    observation_age_ms: Option<u64>,
) -> InputGapDecision {
    // If the OS reports a very recent HID event whose timestamp falls right
    // around our own synthetic foreground post, treat it as agent-generated.
    let last_event_ms = now_ms.saturating_sub(os_idle_ms);
    if last_agent_input_ms > 0
        && last_event_ms >= last_agent_input_ms.saturating_sub(SELF_INPUT_GRACE_MS)
        && last_event_ms <= last_agent_input_ms.saturating_add(POST_DISPATCH_SKEW_MS)
    {
        return InputGapDecision::Ready;
    }

    // Check before the quiet threshold. A human can type and pause while
    // the model is deciding, or intervene during a cooperative wait.
    if observation_age_ms.is_some_and(|age_ms| os_idle_ms < age_ms) {
        return InputGapDecision::UserIntervened;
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
pub(crate) async fn wait_for_quiet_period(
    kind: InputGapKind,
    observed_at: Option<Instant>,
) -> Result<(), String> {
    let policy = kind.policy();
    let started = Instant::now();
    loop {
        let sample_time = Instant::now();
        let Some(idle_ms) = query_os_idle_ms() else {
            return Ok(());
        };
        let elapsed_ms = sample_time.duration_since(started).as_millis() as u64;
        let observation_age_ms =
            observed_at.map(|at| sample_time.saturating_duration_since(at).as_millis() as u64);
        let now_ms = now_epoch_ms();
        let last_agent = LAST_AGENT_FOREGROUND_INPUT_MS.load(Ordering::Acquire);
        match evaluate_input_gap(
            idle_ms,
            elapsed_ms,
            policy,
            now_ms,
            last_agent,
            observation_age_ms,
        ) {
            InputGapDecision::Ready => return Ok(()),
            InputGapDecision::UserIntervened => return Err(USER_INTERVENED.into()),
            InputGapDecision::Wait(slice_ms) => {
                crate::computer_use::control_session::wait(slice_ms).await?;
            }
            InputGapDecision::UserActive => {
                return Err(format!(
                    "[USER_ACTIVE] Keyboard or pointer activity detected (idle {idle_ms}ms < required {}ms). This foreground action was withheld. Let the user finish, then observe the window again before deciding what remains.",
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
            evaluate_input_gap(600, 0, policy, 10_000, 0, None),
            InputGapDecision::Ready
        );
    }

    #[test]
    fn waits_when_busy_and_rejects_once_quiet_window_cannot_fit_in_budget() {
        let policy = InputGapKind::ForegroundInput.policy(); // quiet 500, max 1000
        assert_eq!(
            evaluate_input_gap(100, 0, policy, 10_000, 0, None),
            InputGapDecision::Wait(50)
        );
        // At elapsed=600ms, remaining=400ms < needed=450ms -> fail fast with UserActive!
        assert_eq!(
            evaluate_input_gap(50, 600, policy, 10_600, 0, None),
            InputGapDecision::UserActive
        );
        // At elapsed=600ms, if user already idle 200ms (needed 300ms <= remaining 400ms), still waits.
        assert_eq!(
            evaluate_input_gap(200, 600, policy, 10_600, 0, None),
            InputGapDecision::Wait(50)
        );
    }

    #[test]
    fn masks_agent_own_recent_foreground_input_without_masking_later_human_input() {
        let policy = InputGapKind::ForegroundInput.policy();
        // A 10 ms skew after the agent post is within the timestamp tolerance.
        assert_eq!(
            evaluate_input_gap(40, 0, policy, 10_050, 10_000, Some(900)),
            InputGapDecision::Ready
        );
        // Human movement 80 ms after the agent's move must prevent the press.
        assert_eq!(
            evaluate_input_gap(10, 0, policy, 10_090, 10_000, Some(900)),
            InputGapDecision::UserIntervened
        );
        // Human moves mouse at t=10_400; OS reports idle 20ms at t=10_420 (event at 10_400, diff=400ms > 180ms).
        assert_eq!(
            evaluate_input_gap(20, 0, policy, 10_420, 10_000, None),
            InputGapDecision::Wait(50)
        );
    }

    #[test]
    fn human_input_invalidates_a_decision_even_after_quiet_or_during_wait() {
        let policy = InputGapKind::ForegroundInput.policy();
        // The last human event happened before the observed frame.
        assert_eq!(
            evaluate_input_gap(150, 0, policy, 10_000, 0, Some(100)),
            InputGapDecision::Wait(50)
        );
        // Another event during that wait invalidates the same frame.
        assert_eq!(
            evaluate_input_gap(10, 50, policy, 10_050, 0, Some(150)),
            InputGapDecision::UserIntervened
        );
        // The model took two seconds to decide. The user is already idle.
        assert_eq!(
            evaluate_input_gap(1_000, 0, policy, 12_000, 10_000, Some(2_000)),
            InputGapDecision::UserIntervened
        );
        // A new observation made after that event can inform a new decision.
        assert_eq!(
            evaluate_input_gap(1_000, 0, policy, 12_000, 10_000, Some(700)),
            InputGapDecision::Ready
        );
    }
}
