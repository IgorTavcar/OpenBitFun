//! The identity of a replayable FlowChat figure belongs to the producing session.
use std::path::Path;

use super::tools::framework::{ToolPathResolution, ToolUseContext};

#[cfg(feature = "remote-connect")]
mod bindings;
#[cfg(feature = "remote-connect")]
pub(crate) use bindings::{refreshed_figure_binding, sealed_figure_bindings};

const URI_PREFIX: &str = "openbitfun://current-session/artifacts/visualizations/v2/";
const LEGACY_URI_PREFIX: &str = "openbitfun://current-session/artifacts/visualizations/v1/";
/// Model-facing path. The runtime keeps the URI internally for persistence and
/// remote routing, while prompts and tool receipts use this session-relative
/// spelling so models never have to construct an internal protocol URL.
const MODEL_PATH_PREFIX: &str = "artifacts/visualizations/v2/";
pub(crate) const MAX_SOURCE_BYTES: usize = 1024 * 1024;

/// New writes use the v2 artifact namespace while reads continue to accept v1.
pub(crate) fn canonical_figure_write_path(path: &str) -> String {
    if let Some(name) = path.strip_prefix(MODEL_PATH_PREFIX) {
        return format!("{URI_PREFIX}{name}");
    }
    path.strip_prefix(LEGACY_URI_PREFIX)
        .map(|name| format!("{URI_PREFIX}{name}"))
        .unwrap_or_else(|| path.to_owned())
}

pub(crate) fn model_figure_path(path: &str) -> String {
    path.strip_prefix(URI_PREFIX)
        .map(|name| format!("{MODEL_PATH_PREFIX}{name}"))
        .or_else(|| {
            path.strip_prefix(LEGACY_URI_PREFIX)
                .map(|name| format!("{MODEL_PATH_PREFIX}{name}"))
        })
        .unwrap_or_else(|| path.to_owned())
}

pub(crate) fn figure_uri(path: &str, session_dir: Option<&Path>) -> Option<String> {
    let filename = if let Some(name) = path.strip_prefix(URI_PREFIX) {
        name
    } else if let Some(name) = path.strip_prefix(LEGACY_URI_PREFIX) {
        name
    } else if let Some(name) = path.strip_prefix(MODEL_PATH_PREFIX) {
        name
    } else {
        let path = Path::new(path);
        if !path.is_absolute() {
            return None;
        }
        let parent = path.parent()?;
        let session_dir = session_dir?;
        if parent != session_dir.join("artifacts/visualizations/v2")
            && parent != session_dir.join("artifacts/visualizations/v1")
        {
            return None;
        }
        path.file_name()?.to_str()?
    };
    let slug = filename.strip_suffix(".html")?;
    if slug.is_empty()
        || slug.len() > 96
        || slug.starts_with('-')
        || !slug
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        return None;
    }
    Some(format!("{URI_PREFIX}{filename}"))
}

pub(super) fn written_figure_uri(
    context: &ToolUseContext,
    path: &ToolPathResolution,
) -> Option<String> {
    if path.uses_remote_workspace_backend() {
        return None;
    }
    if path.logical_path.starts_with(URI_PREFIX) || path.logical_path.starts_with(LEGACY_URI_PREFIX)
    {
        return figure_uri(&path.logical_path, None);
    }
    if !path.logical_path.ends_with(".html") {
        return None;
    }
    let root = context
        .current_workspace_session_dir(context.session_id.as_deref()?)
        .ok()?;
    figure_uri(&path.resolved_path, Some(&root))
}

pub(super) fn reference_hint(uri: &str) -> String {
    format!("\nFlowChat attaches this figure to your final reply automatically. Reply in ordinary prose. For explicit placement among several figures, the optional standalone reference is:\nvisualize{}", serde_json::json!({ "path": model_figure_path(uri) }))
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FigureCheckRequest {
    pub source: String,
    pub user_request: Option<String>,
    pub uri: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub tool_call_id: Option<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FigureCheckResult {
    pub rendered_source: Option<String>,
    pub bindings: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default)]
    pub deferred: bool,
}

/// Implemented by the producing host. Headless runtimes defer the check to the reader.
pub type FigureVerifier = std::sync::Arc<
    dyn Fn(
            FigureCheckRequest,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<FigureCheckResult, String>> + Send>,
        > + Send
        + Sync,
>;
static VERIFIER: std::sync::OnceLock<FigureVerifier> = std::sync::OnceLock::new();
pub fn register_figure_verifier(verifier: FigureVerifier) {
    let _ = VERIFIER.set(verifier);
}

/// Validate a figure payload under the Native-first + Explicit WebView Escape Hatch contract.
///
/// Accepts:
/// - Native OpenUI JSON (`kind == "openui-lang"`, nonempty `content`, including explicit `HtmlView`)
/// - Declarative figure JSON (`kind`, `type`, `spec.type`, `charts`, or `renderer == "webview"`)
/// - `<figure data-openbitfun-visualize>` envelopes with a valid `data-openbitfun-openui` or declarative `application/json` script
/// - Explicit WebView escape hatch markup (`data-openbitfun-renderer="webview"`, `data-renderer="webview"`, or `<canvas>`)
///
/// Rejects empty, malformed JSON, broken OpenUI envelopes, and unmarked generic HTML+CSS pages
/// that bypass Native OpenUI / declarative widgets.
pub(super) fn publishable_figure_payload(source: &str) -> bool {
    fn valid_openui_json(json: &str) -> bool {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
            return false;
        };
        value.is_object()
            && value["kind"] == "openui-lang"
            && value["content"]
                .as_str()
                .is_some_and(|program| !program.trim().is_empty())
    }
    fn valid_direct_json(json: &str) -> bool {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
            return false;
        };
        let Some(obj) = value.as_object() else {
            return false;
        };
        if obj.get("kind").and_then(serde_json::Value::as_str) == Some("openui-lang") {
            return obj
                .get("content")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|program| !program.trim().is_empty());
        }
        if obj.get("kind").and_then(serde_json::Value::as_str) == Some("html-document") {
            return obj
                .get("html")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|html| !html.trim().is_empty());
        }
        obj.get("renderer").and_then(serde_json::Value::as_str) == Some("webview")
            || obj
                .get("kind")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|k| !k.trim().is_empty())
            || obj
                .get("type")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|t| !t.trim().is_empty())
            || obj
                .get("spec")
                .and_then(serde_json::Value::as_object)
                .and_then(|spec| spec.get("type"))
                .and_then(serde_json::Value::as_str)
                .is_some_and(|t| !t.trim().is_empty())
            || obj
                .get("charts")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|charts| !charts.is_empty())
    }

    #[derive(Default)]
    struct ScanState {
        saw_openui: bool,
        saw_declarative_json: bool,
        saw_explicit_webview: bool,
        saw_style: bool,
    }

    fn uses_host_theme_tokens(source: &str) -> bool {
        let lower = source.to_ascii_lowercase();
        lower.contains("var(--background)")
            || lower.contains("var(--foreground)")
            || lower.contains("var(--card)")
            || lower.contains("var(--surface)")
            || lower.contains("var(--muted-foreground)")
            || lower.contains("var(--border)")
            || lower.contains("getcomputedstyle")
    }

    fn scan_markup(node: &htmd::node::Node<'_>, state: &mut ScanState) -> bool {
        if let Some(tag) = node.tag_name() {
            if tag == "style" {
                state.saw_style = true;
            }
            if node
                .attr("data-openbitfun-renderer")
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("webview"))
                || node
                    .attr("data-renderer")
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("webview"))
                || tag == "canvas"
            {
                state.saw_explicit_webview = true;
            }
            if tag == "script" {
                let is_json = node
                    .attr("type")
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"));
                if node.attr("data-openbitfun-openui").is_some() {
                    state.saw_openui = true;
                    return is_json
                        && node
                            .children()
                            .first()
                            .and_then(|n| n.text().map(|t| valid_openui_json(&t)))
                            .unwrap_or(false);
                }
                if is_json
                    && node
                        .children()
                        .first()
                        .and_then(|n| n.text().map(|t| valid_direct_json(&t)))
                        .unwrap_or(false)
                {
                    state.saw_declarative_json = true;
                }
            }
        }
        let children = node.children();
        for child in children.iter() {
            if !scan_markup(&child, state) {
                return false;
            }
        }
        true
    }

    let trimmed = source.trim();
    if trimmed.is_empty() || source.len() > MAX_SOURCE_BYTES {
        return false;
    }
    if trimmed.starts_with('{') {
        return valid_direct_json(trimmed);
    }
    let Ok(tree) = htmd::HtmlToMarkdown::new().html_to_tree(source) else {
        return false;
    };
    let mut state = ScanState::default();
    if !scan_markup(&tree.root(), &mut state) {
        return false;
    }
    if state.saw_openui || state.saw_declarative_json {
        return true;
    }
    if state.saw_explicit_webview {
        // Styled WebView figures must bind to host theme tokens instead of hard-coding dark/light shells.
        return !state.saw_style || uses_host_theme_tokens(source);
    }
    false
}

pub(super) async fn verify_written_figure(
    context: &ToolUseContext,
    uri: &str,
    source: &str,
    data: &mut serde_json::Value,
    message: &mut String,
) {
    let model_uri = model_figure_path(uri);
    if context
        .custom_data
        .get(openbitfun_agent_runtime::remote_file_delivery::TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY)
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        data["visualization_checked"] = false.into();
        message.push_str("\nThis reader needs a downloadable file. Write a standalone SVG or HTML in the workspace and include its computer:// link in the final answer.");
        return;
    }
    if source.trim().is_empty() || source.len() > MAX_SOURCE_BYTES {
        data["visualization_checked"] = false.into();
        message.push_str("\nThis revision cannot be published. Write a nonempty figure of at most 1 MiB before replying.");
        return;
    }
    if !publishable_figure_payload(source) {
        data["visualization_checked"] = false.into();
        message.push_str(&format!("\nThis figure was not published. Standard cards, grids, tabs, timelines, charts, and architecture views must use native OpenUI (<script type=\"application/json\" data-openbitfun-openui>) or a declarative JSON figure at {model_uri} so they render natively and follow the host light/dark theme. Only use raw HTML for browser-runtime <canvas>/animation figures explicitly marked with data-openbitfun-renderer=\"webview\" using host CSS variables (var(--background), var(--card), var(--foreground), var(--border))."));
        return;
    }
    let Some(verifier) = VERIFIER.get() else {
        data["visualization_check_deferred"] = true.into();
        message.push_str("\nThis runtime has no background renderer. FlowChat will check this revision on display.");
        message.push_str(&reference_hint(uri));
        return;
    };
    let request = FigureCheckRequest {
        source: source.to_owned(),
        user_request: context
            .custom_data
            .get(super::tools::tool_context_runtime::TURN_USER_REQUEST)
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        uri: uri.into(),
        session_id: context.session_id.clone(),
        turn_id: context.dialog_turn_id.clone(),
        tool_call_id: context.tool_call_id.clone(),
    };
    match verifier(request).await.and_then(|rendered| {
        if rendered
            .rendered_source
            .as_ref()
            .is_some_and(|s| s.is_empty() || s.len() > MAX_SOURCE_BYTES)
        {
            Err("Invalid rendered figure size".to_owned())
        } else {
            Ok(rendered)
        }
    }) {
        Ok(rendered) => {
            if rendered.deferred {
                data["visualization_check_deferred"] = true.into();
                message.push_str("\nThe producing turn is unavailable to the background renderer. FlowChat will verify this revision with its recorded data on display.");
                message.push_str(&reference_hint(uri));
                return;
            }
            if let Some(bindings) = rendered.bindings {
                data["visualization_bindings"] = bindings.into();
            }
            if let Some(html) = rendered.rendered_source {
                data["visualization_rendered_bytes"] = html.len().into();
                data["visualization_rendered_source"] = html.into();
            }
            data["visualization_checked"] = true.into();
            message
                .push_str("\nFlowChat rendered and checked this exact revision in the background.");
            message.push_str(&reference_hint(uri));
        }
        Err(issue) => {
            data["visualization_checked"] = false.into();
            let issue: String = issue.chars().take(500).collect();
            message.push_str(&format!("\nFlowChat could not publish this revision: {issue}. Fix the fragment using Edit or Write at the same destination. The host repeats the check automatically."));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        canonical_figure_write_path, figure_uri, model_figure_path, publishable_figure_payload,
    };
    use std::path::Path;

    #[test]
    fn validates_native_openui_declarative_and_explicit_webview_payloads() {
        assert!(publishable_figure_payload(
            r#"{"kind":"openui-lang","content":"root = Text(\"ok\")"}"#
        ));
        assert!(publishable_figure_payload(
            r#"{"kind":"openui-lang","content":"root = HtmlView(\"<canvas></canvas>\", 320, \"Sim\")"}"#
        ));
        assert!(publishable_figure_payload(
            r#"<figure data-openbitfun-visualize><script data-openbitfun-openui type="application/json">{"kind":"openui-lang","content":"root = Title(\"Hi\")"}</script></figure>"#
        ));
        assert!(publishable_figure_payload(
            r#"<figure data-openbitfun-renderer="webview"><canvas id="pendulum"></canvas><script>requestAnimationFrame(()=>{})</script></figure>"#
        ));
        assert!(publishable_figure_payload(
            r#"<figure data-openbitfun-renderer="webview"><style>body{background:var(--background);color:var(--foreground)}</style><canvas id="pendulum"></canvas><script>requestAnimationFrame(()=>{})</script></figure>"#
        ));
        assert!(publishable_figure_payload(
            r#"{"kind":"line","rows":[{"x":"A","y":1}]}"#
        ));

        assert!(!publishable_figure_payload(""));
        assert!(!publishable_figure_payload("plain text only"));
        assert!(!publishable_figure_payload(
            r#"<style>body{background:#0d1117;color:#fff}</style><div class="grid">Unmarked HTML dashboard</div>"#
        ));
        assert!(!publishable_figure_payload(
            r#"<figure data-openbitfun-renderer="webview"><style>body{background:#0d1016;color:#fff}</style><canvas id="pendulum"></canvas></figure>"#
        ));
        assert!(!publishable_figure_payload("{broken json"));
        assert!(!publishable_figure_payload(
            r#"{"kind":"openui-lang","content":"   "}"#
        ));
        assert!(!publishable_figure_payload(
            r#"<figure data-openbitfun-visualize><script data-openbitfun-openui type="application/json">{"kind":"openui-lang","content":""}</script></figure>"#
        ));
    }

    #[test]
    fn canonicalizes_legacy_and_current_figure_uris() {
        let session = Path::new("/tmp/session");
        for path in [
            "openbitfun://current-session/artifacts/visualizations/v1/legacy.html",
            "openbitfun://current-session/artifacts/visualizations/v2/current.html",
        ] {
            assert_eq!(
                figure_uri(path, Some(session)),
                Some(format!(
                    "openbitfun://current-session/artifacts/visualizations/v2/{}.html",
                    path.rsplit('/').next().unwrap().trim_end_matches(".html")
                ))
            );
        }
    }

    #[test]
    fn canonicalizes_legacy_figure_paths_for_new_writes() {
        assert_eq!(
            canonical_figure_write_path("artifacts/visualizations/v2/model.html"),
            "openbitfun://current-session/artifacts/visualizations/v2/model.html"
        );
        assert_eq!(
            canonical_figure_write_path(
                "openbitfun://current-session/artifacts/visualizations/v1/legacy.html"
            ),
            "openbitfun://current-session/artifacts/visualizations/v2/legacy.html"
        );
        assert_eq!(
            canonical_figure_write_path(
                "openbitfun://current-session/artifacts/visualizations/v2/current.html"
            ),
            "openbitfun://current-session/artifacts/visualizations/v2/current.html"
        );
    }

    #[test]
    fn model_receipts_hide_internal_figure_urls() {
        assert_eq!(
            model_figure_path("openbitfun://current-session/artifacts/visualizations/v2/demo.html"),
            "artifacts/visualizations/v2/demo.html"
        );
        assert_eq!(
            figure_uri("artifacts/visualizations/v2/demo.html", None),
            Some("openbitfun://current-session/artifacts/visualizations/v2/demo.html".into())
        );
    }

    #[test]
    fn accepts_legacy_and_current_artifact_directories() {
        let session = Path::new("/tmp/session");
        assert_eq!(
            figure_uri(
                "/tmp/session/artifacts/visualizations/v1/legacy.html",
                Some(session)
            ),
            Some("openbitfun://current-session/artifacts/visualizations/v2/legacy.html".into())
        );
        assert_eq!(
            figure_uri(
                "/tmp/session/artifacts/visualizations/v2/current.html",
                Some(session)
            ),
            Some("openbitfun://current-session/artifacts/visualizations/v2/current.html".into())
        );
    }
}
