//! Observation lifecycle shared by AX, UIA and AT-SPI providers.
use super::state::ForegroundObservation;
use super::*;
use std::time::Instant;

/// Providers append diagnostic notes even when no control was readable.
/// Those notes alone cannot clear a foreground interruption.
fn has_ax_content(snapshot: &AppStateSnapshot) -> bool {
    !snapshot.nodes.is_empty()
        || snapshot.tree_text.lines().any(|line| {
            let line = line.trim();
            !line.is_empty() && !line.starts_with("[note]")
        })
}

/// The AX worker has already started under the caller's dispatch token. Read
/// the same bound window's stream while it runs. A failed tree cannot publish
/// new pointer geometry, and an unavailable image still leaves the tree usable.
#[cfg(any(target_os = "macos", target_os = "windows", test))]
async fn read_window_state(
    ax: tokio::task::JoinHandle<OpenBitFunResult<AppStateSnapshot>>,
    include_image: bool,
    capture: impl std::future::Future<Output = OpenBitFunResult<ComputerScreenshot>>,
) -> OpenBitFunResult<AppStateSnapshot> {
    let image = if include_image {
        Some(capture.await)
    } else {
        None
    };
    let mut snapshot = ax
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
    match image {
        Some(Ok(shot)) => snapshot.screenshot = Some(shot),
        Some(Err(error)) => snapshot.tree_text.push_str(&format!(
            "\n[note] CAPTURE_UNAVAILABLE: {error}. Accessibility facts remain available; no substitute window was captured.\n"
        )),
        None => {}
    }
    Ok(snapshot)
}

const UNPAINTED_WINDOW_NOTE: &str = "[note] WINDOW_NOT_REPAINTED: The window image is identical to the previous observation although the accessibility tree changed. The application may not have repainted this window, which is common for covered Chromium and Electron windows, or the change may not be visible. Use the tree for the current state; the image does not show whether the input took effect.\n";

impl NativeComputerUseHost {
    pub(crate) async fn get_app_state_inner(
        &self,
        app: AppSelector,
        max_depth: u32,
        focus_window_only: bool,
        capture_screenshot: bool,
    ) -> OpenBitFunResult<AppStateSnapshot> {
        let options = openbitfun_agent_tools::computer_use_host::AppStateReadOptions {
            max_depth,
            focus_window_only,
            include_image: capture_screenshot,
            ..Default::default()
        };
        self.get_app_state_with_read_options_inner(app, options)
            .await
    }

    pub(crate) async fn get_app_state_with_read_options_inner(
        &self,
        app: AppSelector,
        options: openbitfun_agent_tools::computer_use_host::AppStateReadOptions,
    ) -> OpenBitFunResult<AppStateSnapshot> {
        #[cfg(target_os = "linux")]
        if !app.is_empty() {
            crate::computer_use::linux_control_ax::bind_app_selector(&app).await?;
        }
        let scope = crate::computer_use::control_session::observation_scope()
            .map_err(OpenBitFunError::tool)?;
        let observed_at = Instant::now();
        let mut snapshot = self.get_native_app_state_inner(app, &options).await?;
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        debug!(
            "Computer Use observation completed: node_count={} image_bytes={} elapsed_ms={}",
            snapshot.nodes.len(),
            snapshot
                .screenshot
                .as_ref()
                .map_or(0, |shot| shot.bytes.len()),
            observed_at.elapsed().as_millis()
        );
        let pid = snapshot.app.pid.ok_or_else(|| {
            OpenBitFunError::tool("[APP_IDENTITY_UNAVAILABLE] Observation has no process identity")
        })?;
        let mut state = self.state_for_scope(&scope)?;
        snapshot.observation_id = Some(
            state
                .observations
                .record_application(pid)
                .map_err(OpenBitFunError::tool)?,
        );
        if has_ax_content(&snapshot) {
            state.foreground_observation = ForegroundObservation::Observed(observed_at);
        }
        // Only publish coordinates once both reads have returned and the
        // original target, generation and lease are still valid.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(shot) = snapshot.screenshot.as_ref() {
            state.transition_after_screenshot(
                shot.screenshot_id.clone().expect("capture identity"),
                PointerMap::from_screenshot(shot)?,
                super::screenshot::frame_observed_at(observed_at, shot.capture_frame.as_ref()),
            );
        }
        // Apply incremental AX tree diffing when requested (`show_diff: true`),
        // preserving stable node IDs and storing `display_id -> native_idx` so
        // follow-up actions always address the exact native node safely.
        let diff_outcome = crate::computer_use::ax_tree_diff::apply_ax_tree_diff(
            pid,
            &options,
            state.ax_tree_baseline.as_ref(),
            &mut snapshot,
        );
        state.ax_tree_baseline = diff_outcome.next_baseline;
        state
            .observations
            .set_node_idx_map(pid, diff_outcome.display_to_native);

        // Surface any external human activity witnessed during background
        // execution since the prior observation (focus, cursor, or window-order shift).
        if let Some(bg) = crate::computer_use::control_session::snapshot().background_observation {
            if bg.sequence > state.last_reported_bg_seq {
                state.last_reported_bg_seq = bg.sequence;
                let mut changes = Vec::new();
                if !bg.foreground_unchanged {
                    changes.push("foreground app");
                }
                if bg.cursor_unchanged == Some(false) {
                    changes.push("cursor position");
                }
                if bg.window_order_unchanged == Some(false) {
                    changes.push("window z-order");
                }
                if !changes.is_empty() {
                    state.pending_external_activity = Some(format!(
                        "External user activity observed during background execution ({} changed); re-verify target state before destructive actions.",
                        changes.join(", ")
                    ));
                }
            }
        }
        if let Some(notice) = state.pending_external_activity.take() {
            snapshot.external_activity_notice = Some(notice);
        }

        if let Some(shot) = snapshot.screenshot.as_ref() {
            let pixels = {
                use std::hash::{Hash, Hasher};
                let mut hasher = std::collections::hash_map::DefaultHasher::new();
                shot.bytes.hash(&mut hasher);
                hasher.finish()
            };
            if state
                .observations
                .record_frame(pid, pixels, &snapshot.digest)
            {
                // First, because long trees are clipped at the end for the model.
                snapshot.tree_text.insert_str(0, UNPAINTED_WINDOW_NOTE);
            }
        }
        // Native node indices were rebuilt, including same-content observations.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            state.interactive_view_cache.clear();
            state.visual_mark_cache.clear();
        }
        Ok(snapshot)
    }

    /// AX-only observations skip frame retrieval and JPEG encoding. They still
    /// rebuild node identities and obey the same control scope as image-bearing
    /// observations. Existing callers include pixels unless explicitly opted out.
    async fn get_native_app_state_inner(
        &self,
        app: AppSelector,
        options: &openbitfun_agent_tools::computer_use_host::AppStateReadOptions,
    ) -> OpenBitFunResult<AppStateSnapshot> {
        #[cfg(target_os = "macos")]
        {
            // Pre-flight: without Accessibility trust macOS silently truncates
            // the AX subtree to the top-level window/container (~7 nodes for
            // a Tauri WebView app), with no exception. The agent then has no
            // actionable widgets to act on. Fail fast with a structured
            // `[PERMISSION_DENIED]` error so the model can surface the issue
            // Permission requests remain an explicit user action in settings.
            macos::require_ax_trust_for(
                "After granting, retry `desktop.get_app_state` and the AX tree will include all WebView subtree nodes.",
            )?;
            let pid = resolve_pid_macos(self, &app).await?;
            let shared = crate::computer_use::control_session::snapshot();
            if shared.sharing.is_some()
                && !shared
                    .target
                    .as_deref()
                    .is_some_and(|target| target.starts_with(&format!("pid:{pid}/window:")))
            {
                return Err(OpenBitFunError::tool("[SHARED_TARGET_ONLY] Accessibility observation requires the shared application"));
            }
            let max_depth = options.max_depth;
            let focus_window_only = options.focus_window_only || shared.sharing.is_some();
            let max_nodes = options.max_elements.map(|v| v as usize).unwrap_or(5_000);
            let include_closed_menus = options.include_menus;
            let details = options.details;
            debug!(
                "Computer Use AX observation started: pid={pid}, same_process={}",
                pid == std::process::id() as i32
            );
            let ax = crate::computer_use::control_session::spawn_blocking(move || {
                // Wrap in @try/@catch — AX APIs can throw NSException for
                // sandboxed / partially-loaded / dying processes, and an
                // unwound foreign exception aborts the whole openbitfun process
                // (`Rust cannot catch foreign exceptions, aborting`).
                // Only individual same-process AX messages go to main. The
                // walk must remain off-main to serve WebKit's synchronous IPC.
                macos::catch_objc_local(|| {
                    crate::computer_use::macos_ax_dump::dump_app_ax(
                        pid,
                        crate::computer_use::macos_ax_dump::DumpOpts {
                            max_depth,
                            max_nodes,
                            focus_window_only,
                            include_closed_menus,
                            details,
                        },
                    )
                })
            });
            read_window_state(
                ax,
                options.include_image,
                self.capture_app_pid(pid, screenshot::WindowRead::Peek),
            )
            .await
        }
        #[cfg(target_os = "windows")]
        {
            let (pid, hwnd_raw) = self.windows_target(&app).await?;
            let read_opts = options.clone();

            let ax = crate::computer_use::control_session::spawn_blocking(move || {
                let hwnd = windows::Win32::Foundation::HWND(hwnd_raw as *mut std::ffi::c_void);
                crate::computer_use::windows_ax_ui::get_app_state_snapshot_for_window_with_options(
                    hwnd, pid as u32, &read_opts,
                )
            });
            read_window_state(
                ax,
                options.include_image,
                self.capture_window(pid, hwnd_raw, screenshot::WindowRead::Peek),
            )
            .await
        }
        #[cfg(target_os = "linux")]
        {
            crate::computer_use::linux_control_ax::snapshot_with_options(app, options).await
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
        {
            let _ = (app, options);
            Err(OpenBitFunError::tool(
                "[CONTROL_UNSUPPORTED] No accessibility provider",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> AppStateSnapshot {
        serde_json::from_value(serde_json::json!({
            "app":{"name":"Fixture","pid":421,"running":true},
            "tree_text":"Save", "digest":"ready", "captured_at_ms":1
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn window_frame_and_ax_worker_can_progress_together() {
        let (send, receive) = tokio::sync::oneshot::channel();
        let ax = tokio::spawn(async move {
            receive.await.unwrap();
            Ok(tree())
        });
        let capture = async move {
            send.send(()).unwrap();
            Ok(serde_json::from_value(serde_json::json!({
                "screenshot_id":"frame", "bytes":[1,2,3], "mime_type":"image/jpeg",
                "image_width":16, "image_height":12, "native_width":16, "native_height":12,
                "display_origin_x":0, "display_origin_y":0, "vision_scale":1.0
            }))
            .unwrap())
        };
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            read_window_state(ax, true, capture),
        )
        .await
        .expect("the frame must not wait for the AX worker")
        .unwrap();
        assert_eq!(result.tree_text, "Save");
        assert_eq!(
            result.screenshot.unwrap().screenshot_id.as_deref(),
            Some("frame")
        );
    }

    #[tokio::test]
    async fn capture_error_alone_cannot_resume_interrupted_foreground_input() {
        let ax = tokio::spawn(async {
            let mut empty = tree();
            empty.tree_text.clear();
            Ok(empty)
        });
        let result = read_window_state(ax, true, async { Err(OpenBitFunError::tool("fixture")) })
            .await
            .unwrap();
        assert!(result.tree_text.contains("CAPTURE_UNAVAILABLE"));
        assert!(!has_ax_content(&result));
        assert!(result.screenshot.is_none());
    }

    #[tokio::test]
    async fn ax_only_skips_capture_and_missing_pixels_keep_the_tree() {
        let ax = tokio::spawn(async { Ok(tree()) });
        let result = read_window_state(ax, false, async {
            panic!("AX-only read polled the stream")
        })
        .await
        .unwrap();
        assert_eq!(result.tree_text, "Save");
        assert!(result.screenshot.is_none());
        let ax = tokio::spawn(async { Ok(tree()) });
        let result = read_window_state(ax, true, async { Err(OpenBitFunError::tool("fixture")) })
            .await
            .unwrap();
        assert!(result.tree_text.starts_with("Save"));
        assert!(result.tree_text.contains("CAPTURE_UNAVAILABLE"));
        assert!(has_ax_content(&result));
        assert!(result.screenshot.is_none());
    }
}
