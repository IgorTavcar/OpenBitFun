//! Headless Chromium CDP slide/page rasterizer for MiniApp `deck.renderPage`.
//!
//! Renders one HTML slide document into a base64 PNG screenshot or single-page
//! PDF using an isolated, ephemeral headless Chromium-family browser process
//! driven via `openbitfun_core`'s CDP client. Works identically across native
//! desktop, browser/LAN WebUI, mobile remote control, and headless runtimes
//! without depending on any desktop WebView.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use openbitfun_core::agentic::tools::browser_control::browser_launcher::{
    BrowserKind, BrowserLauncher,
};
use openbitfun_core::agentic::tools::browser_control::cdp_client::CdpClient;
use openbitfun_services_core::process_manager::create_tokio_command;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Child;
use tokio::sync::Mutex;

const DEFAULT_WIDTH: u32 = 1280;
const DEFAULT_HEIGHT: u32 = 720;
const MIN_DIMENSION: u32 = 64;
const MAX_DIMENSION: u32 = 4096;
const MAX_HTML_BYTES: usize = 16 * 1024 * 1024;
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(20);
const IDLE_SHUTDOWN_DELAY: Duration = Duration::from_secs(30);
const PNG_DEVICE_SCALE_FACTOR: f64 = 2.0;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RenderSlidePageRequest {
    pub html: String,
    pub format: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RenderFormat {
    Png,
    Pdf,
}

impl RenderFormat {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "png" => Ok(Self::Png),
            "pdf" => Ok(Self::Pdf),
            other => Err(format!("Unsupported slide render format: {other}")),
        }
    }
}

struct BrowserSession {
    child: Child,
    _user_data_dir: tempfile::TempDir,
    cdp: CdpClient,
    frame_id: String,
}

impl BrowserSession {
    async fn send_cdp(&self, method: &str, params: Value) -> Result<Value, String> {
        self.cdp
            .send(method, Some(params))
            .await
            .map_err(|error| format!("CDP {method} failed: {error}"))
    }

    async fn render(
        &self,
        wrapped_html: &str,
        format: RenderFormat,
        width: u32,
        height: u32,
    ) -> Result<String, String> {
        // Reset viewport and clear previous slide state before injecting the next document.
        self.send_cdp(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": width,
                "height": height,
                "deviceScaleFactor": match format {
                    RenderFormat::Png => PNG_DEVICE_SCALE_FACTOR,
                    RenderFormat::Pdf => 1.0,
                },
                "mobile": false,
            }),
        )
        .await?;

        self.send_cdp("Page.navigate", json!({ "url": "about:blank" }))
            .await?;

        self.send_cdp(
            "Page.setDocumentContent",
            json!({
                "frameId": self.frame_id,
                "html": wrapped_html,
            }),
        )
        .await?;

        // Wait deterministically for fonts, inline images, and two paint frames.
        let settle_script = r#"
            (async () => {
                if (document.readyState === 'loading') {
                    await new Promise((resolve) =>
                        document.addEventListener('DOMContentLoaded', resolve, { once: true })
                    );
                }
                if (document.fonts && document.fonts.ready) {
                    await Promise.race([
                        document.fonts.ready,
                        new Promise((resolve) => setTimeout(resolve, 2000)),
                    ]);
                }
                const pendingImages = Array.from(document.images || []).filter((img) => !img.complete);
                if (pendingImages.length > 0) {
                    await Promise.race([
                        Promise.all(
                            pendingImages.map(
                                (img) =>
                                    new Promise((resolve) => {
                                        img.addEventListener('load', resolve, { once: true });
                                        img.addEventListener('error', resolve, { once: true });
                                    })
                            )
                        ),
                        new Promise((resolve) => setTimeout(resolve, 2000)),
                    ]);
                }
                await new Promise((resolve) =>
                    requestAnimationFrame(() => requestAnimationFrame(resolve))
                );
                return true;
            })()
        "#;
        let _ = self
            .send_cdp(
                "Runtime.evaluate",
                json!({
                    "expression": settle_script,
                    "awaitPromise": true,
                    "returnByValue": true,
                }),
            )
            .await?;

        let capture = match format {
            RenderFormat::Png => {
                self.send_cdp(
                    "Page.captureScreenshot",
                    json!({
                        "format": "png",
                        "fromSurface": true,
                        "clip": {
                            "x": 0.0,
                            "y": 0.0,
                            "width": width as f64,
                            "height": height as f64,
                            "scale": 1.0,
                        },
                    }),
                )
                .await?
            }
            RenderFormat::Pdf => {
                self.send_cdp(
                    "Page.printToPDF",
                    json!({
                        "landscape": false,
                        "displayHeaderFooter": false,
                        "printBackground": true,
                        "scale": 1.0,
                        "paperWidth": (width as f64) / 96.0,
                        "paperHeight": (height as f64) / 96.0,
                        "marginTop": 0.0,
                        "marginBottom": 0.0,
                        "marginLeft": 0.0,
                        "marginRight": 0.0,
                        "pageRanges": "1",
                        "preferCSSPageSize": false,
                        "transferMode": "ReturnAsBase64",
                    }),
                )
                .await?
            }
        };

        let base64 = capture
            .get("data")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Headless renderer returned empty output".to_string())?;
        Ok(base64.to_string())
    }

    async fn shutdown(mut self) {
        drop(self.cdp);
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await;
    }
}

struct HeadlessDeckRenderer {
    session: Mutex<Option<BrowserSession>>,
    activity_generation: AtomicU64,
}

impl HeadlessDeckRenderer {
    fn new() -> Self {
        Self {
            session: Mutex::new(None),
            activity_generation: AtomicU64::new(0),
        }
    }

    fn schedule_idle_shutdown(self: &Arc<Self>, generation: u64) {
        let renderer = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(IDLE_SHUTDOWN_DELAY).await;
            if renderer.activity_generation.load(Ordering::Acquire) != generation {
                return;
            }
            let stale = {
                let mut guard = renderer.session.lock().await;
                if renderer.activity_generation.load(Ordering::Acquire) == generation {
                    guard.take()
                } else {
                    None
                }
            };
            if let Some(session) = stale {
                session.shutdown().await;
            }
        });
    }

    async fn render_page(
        self: &Arc<Self>,
        wrapped_html: &str,
        format: RenderFormat,
        width: u32,
        height: u32,
    ) -> Result<String, String> {
        let mut guard = self.session.lock().await;
        let reused = guard.is_some();
        if guard.is_none() {
            *guard = Some(launch_headless_session().await?);
        }

        let first_attempt = guard
            .as_ref()
            .expect("session initialized")
            .render(wrapped_html, format, width, height)
            .await;

        let result = match first_attempt {
            Ok(data) => Ok(data),
            Err(error) if reused => {
                log::warn!("Headless slide renderer session failed on reuse, respawning: {error}");
                if let Some(dead) = guard.take() {
                    dead.shutdown().await;
                }
                let fresh = launch_headless_session().await?;
                let retry = fresh.render(wrapped_html, format, width, height).await;
                if retry.is_ok() {
                    *guard = Some(fresh);
                } else {
                    fresh.shutdown().await;
                }
                retry
            }
            Err(error) => {
                if let Some(dead) = guard.take() {
                    dead.shutdown().await;
                }
                Err(error)
            }
        };

        let generation = self.activity_generation.fetch_add(1, Ordering::AcqRel) + 1;
        drop(guard);
        self.schedule_idle_shutdown(generation);
        result
    }

    async fn shutdown(&self) {
        self.activity_generation.fetch_add(1, Ordering::AcqRel);
        let session = self.session.lock().await.take();
        if let Some(session) = session {
            session.shutdown().await;
        }
    }
}

static RENDERER: OnceLock<Arc<HeadlessDeckRenderer>> = OnceLock::new();

fn renderer() -> Arc<HeadlessDeckRenderer> {
    Arc::clone(RENDERER.get_or_init(|| Arc::new(HeadlessDeckRenderer::new())))
}

pub(crate) async fn shutdown() {
    if let Some(instance) = RENDERER.get() {
        instance.shutdown().await;
    }
}

pub(crate) async fn render_slide_page(request: RenderSlidePageRequest) -> Result<String, String> {
    if request.html.trim().is_empty() {
        return Err("Slide HTML cannot be empty".into());
    }
    if request.html.len() > MAX_HTML_BYTES {
        return Err(format!(
            "Slide HTML exceeds the {} MiB limit",
            MAX_HTML_BYTES / (1024 * 1024)
        ));
    }
    let width = request.width.unwrap_or(DEFAULT_WIDTH);
    let height = request.height.unwrap_or(DEFAULT_HEIGHT);
    if !(MIN_DIMENSION..=MAX_DIMENSION).contains(&width)
        || !(MIN_DIMENSION..=MAX_DIMENSION).contains(&height)
    {
        return Err(format!("Invalid slide render dimensions: {width}x{height}"));
    }
    let format = RenderFormat::parse(&request.format)?;
    let wrapped = wrap_slide_html(&request.html, width, height);
    renderer()
        .render_page(&wrapped, format, width, height)
        .await
}

fn wrap_slide_html(html: &str, width: u32, height: u32) -> String {
    let body = html.trim();
    let lower = body.to_ascii_lowercase();
    let base_css = format!(
        "@page {{ size: {width}px {height}px; margin: 0; }} html, body {{ margin: 0; padding: 0; width: {width}px; height: {height}px; overflow: hidden; -webkit-print-color-adjust: exact; print-color-adjust: exact; }}"
    );
    if lower.starts_with("<!doctype") || lower.starts_with("<html") {
        let style_tag = format!("<style data-obf-export-page>{base_css}</style>");
        if let Some(pos) = lower.find("</head>") {
            let mut out = String::with_capacity(body.len() + style_tag.len());
            out.push_str(&body[..pos]);
            out.push_str(&style_tag);
            out.push_str(&body[pos..]);
            return out;
        }
        return format!("{style_tag}{body}");
    }
    format!(
        "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><style>{base_css}</style></head><body>{body}</body></html>"
    )
}

fn find_headless_browser() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("OPENBITFUN_HEADLESS_BROWSER") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_file() {
                return Ok(path);
            }
            return Err(format!(
                "OPENBITFUN_HEADLESS_BROWSER does not point to an executable: {trimmed}"
            ));
        }
    }

    for kind in [
        BrowserKind::Chrome,
        BrowserKind::Edge,
        BrowserKind::Chromium,
        BrowserKind::Brave,
    ] {
        if BrowserLauncher::is_browser_installed(&kind) {
            let exe = BrowserLauncher::browser_executable(&kind);
            if !exe.trim().is_empty() {
                return Ok(PathBuf::from(exe));
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        for candidate in [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "brave-browser",
        ] {
            if let Ok(path) = which::which(candidate) {
                return Ok(path);
            }
        }
    }

    Err(
        "No Chromium-based browser (Chrome, Edge, Chromium, or Brave) was found to render PDF/PNG slides. Install Chrome or Edge, or set OPENBITFUN_HEADLESS_BROWSER."
            .into(),
    )
}

fn parse_devtools_port(ws_url: &str) -> Result<u16, String> {
    let rest = ws_url
        .strip_prefix("ws://")
        .or_else(|| ws_url.strip_prefix("wss://"))
        .ok_or_else(|| format!("Unexpected DevTools URL: {ws_url}"))?;
    let authority = rest.split('/').next().unwrap_or("");
    let port_str = authority
        .rsplit_once(':')
        .map(|(_, port)| port)
        .ok_or_else(|| format!("Missing port in DevTools URL: {ws_url}"))?;
    port_str
        .parse::<u16>()
        .map_err(|error| format!("Invalid DevTools port in {ws_url}: {error}"))
}

async fn launch_headless_session() -> Result<BrowserSession, String> {
    let browser = find_headless_browser()?;
    let user_data_dir = tempfile::Builder::new()
        .prefix("openbitfun-deck-render-")
        .tempdir()
        .map_err(|error| format!("Failed to create temporary browser profile: {error}"))?;

    let mut cmd = create_tokio_command(&browser);
    cmd.arg("--headless=new")
        .arg("--remote-debugging-port=0")
        .arg("--remote-debugging-address=127.0.0.1")
        .arg(format!(
            "--user-data-dir={}",
            user_data_dir.path().display()
        ))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-extensions")
        .arg("--disable-background-networking")
        .arg("--disable-sync")
        .arg("--disable-component-update")
        .arg("--metrics-recording-only")
        .arg("--hide-scrollbars")
        .arg("--mute-audio")
        .arg("about:blank")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    #[cfg(target_os = "linux")]
    if unsafe { libc::geteuid() } == 0 {
        cmd.arg("--no-sandbox");
    }

    let mut child = cmd.spawn().map_err(|error| {
        format!(
            "Failed to launch headless browser ({}): {error}",
            browser.display()
        )
    })?;

    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture headless browser stderr".to_string())?;
    let ws_url = match read_devtools_ws_url(stderr).await {
        Ok(url) => url,
        Err(error) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(error);
        }
    };
    let port = match parse_devtools_port(&ws_url) {
        Ok(port) => port,
        Err(error) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(error);
        }
    };

    let cdp =
        match tokio::time::timeout(LAUNCH_TIMEOUT, CdpClient::connect_to_first_page(port)).await {
            Ok(Ok(client)) => client,
            Ok(Err(error)) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err(format!(
                    "Failed to connect to headless browser page: {error}"
                ));
            }
            Err(_) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err("Timed out connecting to headless browser page".to_string());
            }
        };

    let session = BrowserSession {
        child,
        _user_data_dir: user_data_dir,
        cdp,
        frame_id: String::new(),
    };

    if let Err(error) = session.send_cdp("Page.enable", json!({})).await {
        session.shutdown().await;
        return Err(error);
    }
    if let Err(error) = session.send_cdp("Runtime.enable", json!({})).await {
        session.shutdown().await;
        return Err(error);
    }
    let frame_tree = match session.send_cdp("Page.getFrameTree", json!({})).await {
        Ok(tree) => tree,
        Err(error) => {
            session.shutdown().await;
            return Err(error);
        }
    };
    let Some(frame_id) = frame_tree
        .pointer("/frameTree/frame/id")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        session.shutdown().await;
        return Err("Headless browser returned no main frame id".to_string());
    };

    Ok(BrowserSession {
        frame_id,
        ..session
    })
}

async fn read_devtools_ws_url(stderr: tokio::process::ChildStderr) -> Result<String, String> {
    let mut reader = BufReader::new(stderr).lines();
    let mut stderr_tail = Vec::new();
    tokio::time::timeout(LAUNCH_TIMEOUT, async {
        while let Ok(Some(line)) = reader.next_line().await {
            if let Some(pos) = line.find("DevTools listening on ") {
                let url = line[pos + "DevTools listening on ".len()..].trim();
                if url.starts_with("ws://") {
                    // Drain remaining stderr in background so the child never blocks on a full pipe.
                    tokio::spawn(
                        async move { while let Ok(Some(_)) = reader.next_line().await {} },
                    );
                    return Ok(url.to_string());
                }
            }
            if stderr_tail.len() < 12 {
                stderr_tail.push(line);
            }
        }
        Err(format!(
            "Headless browser exited before reporting DevTools endpoint: {}",
            stderr_tail.join(" | ")
        ))
    })
    .await
    .map_err(|_| {
        format!(
            "Timed out waiting for headless browser DevTools endpoint: {}",
            stderr_tail.join(" | ")
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::{parse_devtools_port, wrap_slide_html, RenderFormat};

    #[test]
    fn wrap_slide_html_injects_page_size_into_full_document() {
        let html =
            "<!doctype html><html><head><title>Deck</title></head><body><h1>Hi</h1></body></html>";
        let wrapped = wrap_slide_html(html, 1280, 720);
        assert!(wrapped.contains("@page { size: 1280px 720px; margin: 0; }"));
        assert!(wrapped.contains("print-color-adjust: exact"));
        assert!(wrapped.contains("</style></head>"));
    }

    #[test]
    fn wrap_slide_html_wraps_fragments_with_utf8_charset() {
        let wrapped = wrap_slide_html("<main>中文幻灯片</main>", 1280, 720);
        assert!(wrapped.starts_with("<!DOCTYPE html>"));
        assert!(wrapped.contains("<meta charset=\"UTF-8\">"));
        assert!(wrapped.contains("<main>中文幻灯片</main>"));
    }

    #[test]
    fn render_format_accepts_png_and_pdf_only() {
        assert_eq!(RenderFormat::parse("png").unwrap(), RenderFormat::Png);
        assert_eq!(RenderFormat::parse("PDF").unwrap(), RenderFormat::Pdf);
        assert!(RenderFormat::parse("svg").is_err());
    }

    #[test]
    fn parse_devtools_port_extracts_loopback_port() {
        assert_eq!(
            parse_devtools_port("ws://127.0.0.1:54321/devtools/browser/abc").unwrap(),
            54321
        );
        assert!(parse_devtools_port("http://127.0.0.1:54321").is_err());
    }
}
