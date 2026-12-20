//! Render a product-supplied document in a fresh, network-isolated Chromium profile.
use crate::process_manager::create_tokio_command;
use anyhow::{anyhow, Context, Result};
use std::{path::PathBuf, process::Stdio, time::Duration};

fn browser() -> Result<PathBuf> {
    let mut candidates = Vec::<PathBuf>::new();
    #[cfg(target_os = "macos")]
    for suffix in [
        "Google Chrome.app/Contents/MacOS/Google Chrome",
        "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "Chromium.app/Contents/MacOS/Chromium",
    ] {
        candidates.push(PathBuf::from("/Applications").join(suffix));
    }
    #[cfg(windows)]
    for root in ["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"]
        .iter()
        .filter_map(std::env::var_os)
    {
        for suffix in [
            r"Google\Chrome\Application\chrome.exe",
            r"Microsoft\Edge\Application\msedge.exe",
        ] {
            candidates.push(PathBuf::from(&root).join(suffix));
        }
    }
    #[cfg(target_os = "linux")]
    for path in [
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/google-chrome",
        "/opt/google/chrome/chrome",
        "/usr/bin/microsoft-edge",
        "/snap/bin/chromium",
    ] {
        candidates.push(PathBuf::from(path));
    }
    candidates.into_iter().find(|p| p.is_file()).ok_or_else(|| anyhow!("Offline scene renderer unavailable on the Agent host. Install Chromium, Google Chrome or Microsoft Edge."))
}

/// Only immutable application assets belong in script/style. Data enters through a base64 text node.
/// The caller owns decoding the similarly encoded result; no controller filesystem or browser session is used.
pub async fn render(script: Vec<u8>, style: Vec<u8>, input: String) -> Result<String> {
    let browser = browser()?;
    if !input
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return Err(anyhow!("Invalid encoded renderer input"));
    }
    let directory = tokio::task::spawn_blocking(move || -> Result<_> {
        let dir = tempfile::Builder::new().prefix("openbitfun-render-").tempdir()?;
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        std::fs::write(dir.path().join("runtime.js"), script)?;
        std::fs::write(dir.path().join("style.css"), style)?;
        let html = format!(r#"<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-{nonce}'; style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src data: blob:; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"><link rel="stylesheet" href="style.css"></head><body><div hidden id="offline-scene-request">{input}</div><script nonce="{nonce}" src="runtime.js"></script></body></html>"#);
        std::fs::write(dir.path().join("index.html"),html)?;
        Ok(dir)
    }).await??;
    let mut command = create_tokio_command(browser);
    command
        .args([
            "--headless",
            "--disable-gpu",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-breakpad",
            "--disable-sync",
            "--no-first-run",
            "--no-default-browser-check",
            "--host-resolver-rules=MAP * ~NOTFOUND",
            "--virtual-time-budget=20000",
            "--dump-dom",
        ])
        .arg(format!(
            "--user-data-dir={}",
            directory.path().join("profile").display()
        ))
        .arg(directory.path().join("index.html"))
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(45), command.output())
        .await
        .context("Offline rendering timed out")??;
    let page = String::from_utf8(output.stdout)?;
    // Chromium can return a nonzero status while tearing down an isolated OS home
    // after it has already printed the completed document. Only the worker emits this
    // receipt, after replacing the body; an incomplete DOM is always an error.
    page.split_once("<body><pre id=\"scene-result\">")
        .and_then(|(_, tail)| tail.split_once("</pre></body>"))
        .map(|(encoded, _)| encoded.to_owned())
        .filter(|encoded| !encoded.is_empty())
        .ok_or_else(|| {
            anyhow!(
                "Offline renderer produced no completion receipt ({}).",
                output.status
            )
        })
}
