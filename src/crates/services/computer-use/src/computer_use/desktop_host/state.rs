//! Host-local observations and interaction feedback; control authority lives in control_session.
use super::PointerMap;
use openbitfun_agent_tools::computer_use_host::ComputerUseLastMutationKind;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use openbitfun_agent_tools::computer_use_host::VisualMark;
use std::time::Instant;
use tool_runtime::computer_use::ComputerUseOptimizer;

/// Independent of the click/Enter guard. Trusting an OCR move or text write
/// must never re-arm a command interrupted by human input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ForegroundObservation {
    Unobserved,
    Observed(Instant),
    Interrupted,
}

/// Freshness for foreground input only. A click consumes the pointer position,
/// but can establish keyboard focus in the observed window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InputReadiness {
    NeedsObservation,
    Ready,
    AfterPrimaryClick,
}

impl InputReadiness {
    pub(super) fn needs_capture_for_click(self) -> bool {
        self != Self::Ready
    }

    pub(super) fn enter_ready(self) -> bool {
        self != Self::NeedsObservation
    }
}

/// Unified mutable session state for computer use — one mutex instead of five.
/// State transitions are applied centrally after each action (screenshot, pointer move, click, etc.).
#[derive(Debug)]
pub(super) struct ComputerUseSessionMutableState {
    pub(super) observations: crate::computer_use::observation_cache::ObservationCache<PointerMap>,
    pub(super) input_readiness: InputReadiness,
    pub(super) foreground_observation: ForegroundObservation,
    /// A foreground move and press are separate calls. Reject an intervening
    /// change of physical cursor position or window geometry, even within one HWND.
    #[cfg(target_os = "windows")]
    pub(super) moved_to: Option<super::windows_input::Destination>,
    /// After click / key / type / scroll / drag: recommend a **`screenshot`** to confirm UI state (Cowork verify).
    /// Cleared on the next successful `screenshot_display`.
    pub(super) pending_verify_screenshot: bool,
    /// Bounded action evidence; hashes alone never verify task completion.
    pub(super) optimizer: ComputerUseOptimizer,
    /// Most-recent action **kind** that mutated UI / pointer state. Surfaced
    /// to the model via `interaction_state.last_mutation` so it can pair the
    /// right verification step (e.g. after `Click` + `pending_verify` ⇒ take
    /// a confirming `screenshot`; after `TypeText` ⇒ may chain Enter without
    /// re-screenshotting because typing does not move the pointer).
    pub(super) last_mutation_kind: Option<ComputerUseLastMutationKind>,
    /// Caller-pinned target display (set via `desktop.focus_display`).
    /// When set, all subsequent screenshots / peeks / locates use this
    /// display instead of "screen under the mouse pointer". The model
    /// uses this to disambiguate multi-monitor targets explicitly.
    pub(super) preferred_display_id: Option<u32>,
    /// Last non-truncated AX snapshot baseline for `show_diff: true`. Cleared
    /// automatically on control scope change or target rebind.
    pub(super) ax_tree_baseline: Option<crate::computer_use::ax_tree_diff::AxTreeBaseline>,
    /// External human activity observed during background execution (focus,
    /// cursor, or window-order change), surfaced once on the next observation.
    pub(super) pending_external_activity: Option<String>,
    /// Sequence number of the last `BackgroundObservation` already inspected
    /// for external activity notices so the same notice is never repeated.
    pub(super) last_reported_bg_seq: u64,
    /// Most-recent Set-of-Mark interactive view per pid. Used to resolve
    /// `interactive_*` numeric `i` indices back to AX node indices and to
    /// detect stale-view usage via `before_view_digest`.
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(super) interactive_view_cache: std::collections::HashMap<i32, CachedInteractiveView>,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(super) visual_mark_cache: std::collections::HashMap<i32, CachedVisualMarkView>,
}

#[derive(Debug, Clone)]
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) struct CachedInteractiveView {
    pub(super) digest: String,
    /// `i` → `node_idx` map (dense, indexed by `i`).
    pub(super) elements: Vec<openbitfun_agent_tools::computer_use_host::InteractiveElement>,
}

#[derive(Debug, Clone)]
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) struct CachedVisualMarkView {
    pub(super) digest: String,
    pub(super) marks: Vec<VisualMark>,
    pub(super) screenshot_id: Option<String>,
}

impl ComputerUseSessionMutableState {
    pub(super) fn synchronize(
        &mut self,
        scope: &openbitfun_agent_tools::computer_use_control::ObservationScope,
    ) {
        if self.observations.synchronize(scope) {
            self.clear_derived_state();
        }
    }
    fn clear_derived_state(&mut self) {
        self.input_readiness = InputReadiness::NeedsObservation;
        self.foreground_observation = ForegroundObservation::Unobserved;
        self.pending_verify_screenshot = false;
        self.last_mutation_kind = None;
        self.optimizer.clear_history();
        self.ax_tree_baseline = None;
        self.pending_external_activity = None;
        self.last_reported_bg_seq = 0;
        #[cfg(target_os = "windows")]
        {
            self.moved_to = None;
        }
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            self.interactive_view_cache.clear();
            self.visual_mark_cache.clear();
        }
    }

    pub(super) fn new() -> Self {
        Self {
            observations: Default::default(),
            input_readiness: InputReadiness::NeedsObservation,
            foreground_observation: ForegroundObservation::Unobserved,
            #[cfg(target_os = "windows")]
            moved_to: None,
            pending_verify_screenshot: false,
            optimizer: ComputerUseOptimizer::new(),
            last_mutation_kind: None,
            preferred_display_id: None,
            ax_tree_baseline: None,
            pending_external_activity: None,
            last_reported_bg_seq: 0,
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            interactive_view_cache: std::collections::HashMap::new(),
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            visual_mark_cache: std::collections::HashMap::new(),
        }
    }

    pub(super) fn interrupt_foreground_input(&mut self) {
        self.foreground_observation = ForegroundObservation::Interrupted;
        self.input_readiness = InputReadiness::NeedsObservation;
        self.observations.clear_images();
        #[cfg(target_os = "windows")]
        {
            self.moved_to = None;
        }
    }

    /// Use the start of the read, so a human event during capture or encoding
    /// cannot be mistaken for one that preceded the returned observation.
    pub(super) fn transition_after_screenshot(
        &mut self,
        id: String,
        map: PointerMap,
        observed_at: Instant,
    ) {
        self.observations.record_image(id, map);
        self.foreground_observation = ForegroundObservation::Observed(observed_at);
        #[cfg(target_os = "windows")]
        {
            self.moved_to = None;
        }
        self.input_readiness = InputReadiness::Ready;
        self.pending_verify_screenshot = false;
        self.last_mutation_kind = Some(ComputerUseLastMutationKind::Screenshot);
    }

    /// Movement, scroll and keyboard shortcuts can change the next input's destination.
    pub(super) fn transition_after_pointer_mutation(&mut self) {
        self.input_readiness = InputReadiness::NeedsObservation;
        // Note: `last_mutation_kind` is set explicitly by the calling
        // action (PointerMove / Click / Scroll / KeyChord / TypeText / Drag)
        // so we do not overwrite it here with a generic value.
    }

    pub(super) fn transition_after_click(&mut self, primary: bool) {
        self.input_readiness = if primary && self.observations.latest_image().is_some() {
            InputReadiness::AfterPrimaryClick
        } else {
            InputReadiness::NeedsObservation
        };
        self.pending_verify_screenshot = true;
        self.last_mutation_kind = Some(ComputerUseLastMutationKind::Click);
    }

    /// Consume readiness before dispatch. A failed native key-up can follow a
    /// delivered key-down, so an error must not leave a second submit armed.
    pub(super) fn take_enter_readiness(&mut self) -> InputReadiness {
        std::mem::replace(&mut self.input_readiness, InputReadiness::NeedsObservation)
    }

    pub(super) fn forget_click_focus(&mut self) {
        if self.input_readiness == InputReadiness::AfterPrimaryClick {
            self.input_readiness = InputReadiness::NeedsObservation;
        }
    }

    /// Called after key, typing, scroll, or drag — UI likely changed; next `screenshot` should confirm.
    pub(super) fn transition_after_committed_ui_action(&mut self) {
        self.pending_verify_screenshot = true;
    }

    pub(super) fn record_mutation(&mut self, kind: ComputerUseLastMutationKind) {
        self.last_mutation_kind = Some(kind);
    }
}
