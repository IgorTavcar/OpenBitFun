//! Terminal helpers for GitHub OAuth sign-in shared by `StartupPage` and `ChatMode`.
//!
//! Solves three terminal-specific failure modes of long OAuth URLs:
//! 1. Automatically opens the full, unmodified URL in the local desktop browser
//!    (skipping SSH / headless environments and using `rundll32` on Windows so
//!    `&` query separators are never interpreted by `cmd.exe`).
//! 2. Copies the exact full URL to the clipboard (local `arboard` and terminal
//!    OSC 52 passthrough for SSH sessions) so users never have to click or copy
//!    a wrapped multi-line URL whose `redirect_uri` would get truncated.
//! 3. Polls the pending transaction in the background on the Tokio runtime so
//!    CLI completes sign-in automatically just like Desktop, Phone, and Browser.

use std::io::{IsTerminal, Write};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use openbitfun_core::service::remote_connect::account_runtime::{
    AccountLoginProgress, AccountLoginResult, AccountRuntime,
};
use openbitfun_product_domains::account::{validate_github_authorization_url, GitHubAuthStart};
use tokio::sync::mpsc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ClipboardCopyOutcome {
    Native,
    TerminalOsc52,
    Failed(String),
}

pub(crate) enum GitHubPollEvent {
    Complete(AccountLoginResult),
    Expired(String),
    TransientError(String),
}

pub(crate) struct GitHubAutoPoller {
    transaction_id: String,
    rx: mpsc::UnboundedReceiver<GitHubPollEvent>,
    abort: tokio::task::AbortHandle,
}

impl Drop for GitHubAutoPoller {
    fn drop(&mut self) {
        self.abort.abort();
    }
}

impl GitHubAutoPoller {
    pub(crate) fn start(
        rt_handle: &tokio::runtime::Handle,
        account: Arc<AccountRuntime>,
        authorization: &GitHubAuthStart,
    ) -> Self {
        let transaction_id = authorization.transaction_id.clone();
        let poll_interval =
            Duration::from_secs(u64::from(authorization.poll_interval_seconds.clamp(2, 15)));
        let expires_at = authorization.expires_at;
        let (tx, rx) = mpsc::unbounded_channel();
        let tx_id = transaction_id.clone();

        let handle = rt_handle.spawn(async move {
            let mut consecutive_errors: u32 = 0;
            loop {
                let wait = if consecutive_errors == 0 {
                    poll_interval
                } else {
                    poll_interval
                        .saturating_mul(consecutive_errors.min(4))
                        .min(Duration::from_secs(15))
                };
                tokio::time::sleep(wait).await;

                let now_secs = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs() as i64;
                if expires_at > 0 && now_secs >= expires_at {
                    let _ = tx.send(GitHubPollEvent::Expired(
                        "GitHub sign-in expired. Press R to start again.".to_string(),
                    ));
                    break;
                }

                match account.advance_github_login(Some(tx_id.clone())).await {
                    Ok(AccountLoginProgress::Waiting) => {
                        consecutive_errors = 0;
                    }
                    Ok(AccountLoginProgress::Complete(login)) => {
                        let _ = tx.send(GitHubPollEvent::Complete(login));
                        break;
                    }
                    Ok(AccountLoginProgress::Authorization(_)) => {
                        break;
                    }
                    Err(error) => {
                        let text = error.to_string();
                        if is_terminal_github_poll_error(&text) {
                            let _ = tx.send(GitHubPollEvent::Expired(
                                "GitHub sign-in expired or was cancelled. Press R to start again."
                                    .to_string(),
                            ));
                            break;
                        }
                        consecutive_errors = consecutive_errors.saturating_add(1);
                        let _ = tx.send(GitHubPollEvent::TransientError(text));
                    }
                }
            }
        });

        Self {
            transaction_id,
            rx,
            abort: handle.abort_handle(),
        }
    }

    pub(crate) fn transaction_id(&self) -> &str {
        &self.transaction_id
    }

    pub(crate) fn try_recv(&mut self) -> Option<GitHubPollEvent> {
        self.rx.try_recv().ok()
    }
}

fn is_terminal_github_poll_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("expired")
        || lower.contains("not completed")
        || lower.contains("auth_transaction_missing")
        || lower.contains("was not found")
}

fn env_present(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|v| !v.is_empty())
}

pub(crate) fn is_ssh_session() -> bool {
    is_ssh_session_with_env(env_present)
}

fn is_ssh_session_with_env(has_env: impl Fn(&str) -> bool) -> bool {
    has_env("SSH_CONNECTION") || has_env("SSH_CLIENT") || has_env("SSH_TTY")
}

pub(crate) fn can_open_local_browser() -> bool {
    can_open_local_browser_with_env(std::env::consts::OS, env_present)
}

fn can_open_local_browser_with_env(os: &str, has_env: impl Fn(&str) -> bool) -> bool {
    if is_ssh_session_with_env(&has_env) {
        return false;
    }
    match os {
        "macos" | "windows" => true,
        _ => has_env("DISPLAY") || has_env("WAYLAND_DISPLAY"),
    }
}

pub(crate) fn open_github_url_in_browser(url: &str) -> Result<(), String> {
    crate::account::open_github_url_in_browser(url)
}

fn format_osc52_sequence(text: &str, in_tmux: bool, in_screen: bool) -> String {
    let encoded = base64::engine::general_purpose::STANDARD.encode(text.as_bytes());
    if in_tmux {
        format!("\x1bPtmux;\x1b\x1b]52;c;{encoded}\x07\x1b\\")
    } else if in_screen {
        format!("\x1bP\x1b]52;c;{encoded}\x07\x1b\\")
    } else {
        format!("\x1b]52;c;{encoded}\x07")
    }
}

fn write_osc52_to_terminal(text: &str) -> Result<(), String> {
    let mut stdout = std::io::stdout();
    if !stdout.is_terminal() {
        return Err("stdout is not a terminal".to_string());
    }
    let seq = format_osc52_sequence(text, env_present("TMUX"), env_present("STY"));
    stdout
        .write_all(seq.as_bytes())
        .and_then(|_| stdout.flush())
        .map_err(|error| error.to_string())
}

pub(crate) fn copy_url_to_clipboard(url: &str) -> ClipboardCopyOutcome {
    if !validate_github_authorization_url(url) {
        return ClipboardCopyOutcome::Failed("Invalid GitHub authorization URL.".to_string());
    }
    if !is_ssh_session() {
        if let Ok(mut clipboard) = arboard::Clipboard::new() {
            if clipboard.set_text(url.to_string()).is_ok() {
                return ClipboardCopyOutcome::Native;
            }
        }
    }
    match write_osc52_to_terminal(url) {
        Ok(()) => ClipboardCopyOutcome::TerminalOsc52,
        Err(error) => ClipboardCopyOutcome::Failed(error),
    }
}

/// Automatically delivers the GitHub OAuth link upon starting sign-in:
/// opens the local browser when a GUI session is available, or copies the full
/// URL to the clipboard (including OSC 52 over SSH) on headless hosts.
pub(crate) fn deliver_github_authorization_link(url: &str) -> String {
    if can_open_local_browser() && open_github_url_in_browser(url).is_ok() {
        return "Opened GitHub sign-in in your browser. Waiting for authorization… (O Open again, C Copy link)".to_string();
    }
    match copy_url_to_clipboard(url) {
        ClipboardCopyOutcome::Native => {
            "Full sign-in link copied to clipboard. Paste it into your browser — waiting automatically…".to_string()
        }
        ClipboardCopyOutcome::TerminalOsc52 => {
            "Sent full link to your clipboard (OSC 52). Paste into your browser (press C to copy again) — waiting…".to_string()
        }
        ClipboardCopyOutcome::Failed(_) => {
            "Press C to copy the full link or O to open in browser — waiting for authorization…".to_string()
        }
    }
}

pub(crate) fn format_copy_status(outcome: ClipboardCopyOutcome) -> String {
    match outcome {
        ClipboardCopyOutcome::Native => {
            "Copied the full GitHub sign-in link to your clipboard. Paste it into your browser."
                .to_string()
        }
        ClipboardCopyOutcome::TerminalOsc52 => {
            "Sent the full GitHub sign-in link to your terminal clipboard (OSC 52). Paste it into your browser."
                .to_string()
        }
        ClipboardCopyOutcome::Failed(_) => {
            "Could not access clipboard. Select the borderless link above carefully or use email sign-in (Esc)."
                .to_string()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_detection_skips_ssh_and_headless_linux() {
        assert!(can_open_local_browser_with_env("macos", |_| false));
        assert!(can_open_local_browser_with_env("windows", |_| false));
        assert!(!can_open_local_browser_with_env("linux", |_| false));
        assert!(can_open_local_browser_with_env("linux", |k| k == "DISPLAY"));
        assert!(can_open_local_browser_with_env("linux", |k| {
            k == "WAYLAND_DISPLAY"
        }));
        assert!(!can_open_local_browser_with_env("macos", |k| {
            k == "SSH_CONNECTION"
        }));
        assert!(!can_open_local_browser_with_env("linux", |k| {
            k == "DISPLAY" || k == "SSH_TTY"
        }));
    }

    #[test]
    fn windows_browser_opener_uses_rundll32_to_preserve_ampersands() {
        let url = "https://github.com/login/oauth/authorize?client_id=Ov23li&redirect_uri=https%3A%2F%2Fauth.openbitfun.com%2Fapi%2Fv1%2Fauth%2Fgithub%2Fcallback&state=s";
        let (prog, args) = crate::account::browser_open_command("windows", url);
        assert_eq!(prog, "rundll32");
        assert_eq!(args, vec!["url.dll,FileProtocolHandler", url]);

        let (mac_prog, mac_args) = crate::account::browser_open_command("macos", url);
        assert_eq!(mac_prog, "open");
        assert_eq!(mac_args, vec![url]);
    }

    #[test]
    fn osc52_formats_plain_tmux_and_screen_sequences() {
        let url = "https://github.com/login/oauth/authorize?state=abc";
        let encoded = base64::engine::general_purpose::STANDARD.encode(url.as_bytes());
        assert_eq!(
            format_osc52_sequence(url, false, false),
            format!("\x1b]52;c;{encoded}\x07")
        );
        assert_eq!(
            format_osc52_sequence(url, true, false),
            format!("\x1bPtmux;\x1b\x1b]52;c;{encoded}\x07\x1b\\")
        );
        assert_eq!(
            format_osc52_sequence(url, false, true),
            format!("\x1bP\x1b]52;c;{encoded}\x07\x1b\\")
        );
    }

    #[test]
    fn open_and_copy_reject_invalid_or_truncated_github_urls() {
        assert!(open_github_url_in_browser("https://evil.example/oauth?state=1").is_err());
        assert!(open_github_url_in_browser(
            "https://github.com/login/oauth/authorize?client_id=x&redirect_uri=https%3A%2F%2Fauth.openbitfun.com"
        )
        .is_err());
        assert!(matches!(
            copy_url_to_clipboard("https://evil.example/oauth?state=1"),
            ClipboardCopyOutcome::Failed(_)
        ));
    }
}
