//! Auto-start service integration for the CLI daemon.
//!
//! Linux: systemd user unit + `loginctl enable-linger` so the daemon starts at
//! boot and keeps running without an interactive login session.
//! macOS: LaunchAgent (`launchctl bootstrap`).
//! Other platforms: explicit unsupported error.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};

#[cfg(target_os = "macos")]
const LAUNCH_AGENT_LABEL: &str = "com.openbitfun.cli.daemon";

#[cfg(all(unix, not(target_os = "macos")))]
const SYSTEMD_UNIT_NAME: &str = "openbitfun-cli-daemon.service";

fn current_exe_path() -> Result<PathBuf> {
    std::env::current_exe().context("resolve current executable path")
}

#[cfg(all(unix, not(target_os = "macos")))]
fn systemd_unit_path() -> Result<PathBuf> {
    let config_home = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".config")))
        .ok_or_else(|| anyhow!("cannot determine config directory"))?;
    Ok(config_home.join("systemd/user").join(SYSTEMD_UNIT_NAME))
}

#[cfg(any(test, all(unix, not(target_os = "macos"))))]
fn render_systemd_unit(executable: &Path) -> String {
    format!(
        "[Unit]\n\
         Description=OpenBitFun CLI account device host\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         ExecStart={} daemon run\n\
         Restart=on-failure\n\
         RestartSec=5\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n",
        executable.display()
    )
}

#[cfg(target_os = "macos")]
fn launch_agent_path() -> Result<PathBuf> {
    let home = dirs::home_dir().ok_or_else(|| anyhow!("cannot determine home directory"))?;
    Ok(home
        .join("Library/LaunchAgents")
        .join(format!("{LAUNCH_AGENT_LABEL}.plist")))
}

#[cfg(target_os = "macos")]
fn render_launch_agent(executable: &Path) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \
         \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
         \t<key>Label</key>\n\
         \t<string>{LAUNCH_AGENT_LABEL}</string>\n\
         \t<key>ProgramArguments</key>\n\
         \t<array>\n\
         \t\t<string>{}</string>\n\
         \t\t<string>daemon</string>\n\
         \t\t<string>run</string>\n\
         \t</array>\n\
         \t<key>RunAtLoad</key>\n\
         \t<true/>\n\
         \t<key>KeepAlive</key>\n\
         \t<dict>\n\
         \t\t<key>Crashed</key>\n\
         \t\t<true/>\n\
         \t</dict>\n\
         </dict>\n\
         </plist>\n",
        executable.display()
    )
}

fn run_command(program: &str, args: &[&str]) -> Result<std::process::Output> {
    openbitfun_services_core::process_manager::create_command(program)
        .args(args)
        .output()
        .with_context(|| format!("run `{program} {}`", args.join(" ")))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn run_systemctl_user(args: &[&str]) -> Result<std::process::Output> {
    // Non-interactive SSH commands commonly omit XDG_RUNTIME_DIR even when
    // logind has a healthy user manager. Supplying its canonical owner-only
    // runtime directory lets systemctl find the same user bus without putting
    // any account secret in the environment.
    // SAFETY: getuid has no preconditions and does not dereference pointers.
    let uid = unsafe { libc::getuid() };
    let mut command = openbitfun_services_core::process_manager::create_command("systemctl");
    command.arg("--user").args(args);
    if std::env::var_os("XDG_RUNTIME_DIR").is_none() {
        command.env("XDG_RUNTIME_DIR", format!("/run/user/{uid}"));
    }
    command
        .output()
        .with_context(|| format!("run `systemctl --user {}`", args.join(" ")))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ServiceRestartOutcome {
    NotInstalled,
    Restarted {
        service: String,
    },
    Failed {
        service: String,
        command: String,
        error: String,
    },
}

/// Restart an installed auto-start daemon service (systemd user unit on Linux,
/// LaunchAgent on macOS) so a freshly installed binary takes effect.
pub(crate) fn restart_installed_service() -> ServiceRestartOutcome {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // Check both XDG_CONFIG_HOME (via systemd_unit_path) and ~/.config so
        // an older install written before XDG_CONFIG_HOME changed is still found.
        let installed = systemd_unit_path().is_ok_and(|path| path.is_file())
            || dirs::home_dir().is_some_and(|home| {
                home.join(".config/systemd/user")
                    .join(SYSTEMD_UNIT_NAME)
                    .is_file()
            });
        if !installed {
            return ServiceRestartOutcome::NotInstalled;
        }
        let recovery = format!("systemctl --user restart {SYSTEMD_UNIT_NAME}");
        match run_systemctl_user(&["try-restart", SYSTEMD_UNIT_NAME]) {
            Ok(output) if output.status.success() => ServiceRestartOutcome::Restarted {
                service: SYSTEMD_UNIT_NAME.to_string(),
            },
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let detail = if stderr.is_empty() {
                    format!("exit status {}", output.status)
                } else {
                    stderr
                };
                ServiceRestartOutcome::Failed {
                    service: SYSTEMD_UNIT_NAME.to_string(),
                    command: recovery,
                    error: detail,
                }
            }
            Err(error) => ServiceRestartOutcome::Failed {
                service: SYSTEMD_UNIT_NAME.to_string(),
                command: recovery,
                error: error.to_string(),
            },
        }
    }

    #[cfg(target_os = "macos")]
    {
        if !launch_agent_path().is_ok_and(|path| path.is_file()) {
            return ServiceRestartOutcome::NotInstalled;
        }
        // SAFETY: getuid has no preconditions and does not dereference pointers.
        let uid = unsafe { libc::getuid() };
        let target = format!("gui/{uid}/{LAUNCH_AGENT_LABEL}");
        let recovery = format!("launchctl kickstart -k {target}");
        match run_command("launchctl", &["kickstart", "-k", &target]) {
            Ok(output) if output.status.success() => ServiceRestartOutcome::Restarted {
                service: LAUNCH_AGENT_LABEL.to_string(),
            },
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let detail = if stderr.is_empty() {
                    format!("exit status {}", output.status)
                } else {
                    stderr
                };
                ServiceRestartOutcome::Failed {
                    service: LAUNCH_AGENT_LABEL.to_string(),
                    command: recovery,
                    error: detail,
                }
            }
            Err(error) => ServiceRestartOutcome::Failed {
                service: LAUNCH_AGENT_LABEL.to_string(),
                command: recovery,
                error: error.to_string(),
            },
        }
    }

    #[cfg(not(unix))]
    {
        ServiceRestartOutcome::NotInstalled
    }
}

#[cfg(target_os = "macos")]
fn ensure_success(program: &str, args: &[&str]) -> Result<()> {
    let output = run_command(program, args)?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(anyhow!(
        "`{program} {}` failed: {}",
        args.join(" "),
        stderr.trim()
    ))
}

/// Queue a restart from inside the service rather than waiting for it to stop
/// the process that requested the restart.
pub(super) fn queue_peer_update_restart() -> Result<()> {
    #[cfg(all(unix, not(target_os = "macos")))]
    return ensure_systemctl_user_success(&["--no-block", "try-restart", SYSTEMD_UNIT_NAME]);
    #[cfg(target_os = "macos")]
    {
        // SAFETY: getuid has no preconditions.
        let uid = unsafe { libc::getuid() };
        let target = format!("gui/{uid}/{LAUNCH_AGENT_LABEL}");
        return ensure_success("launchctl", &["kickstart", "-k", &target]);
    }
    #[cfg(not(unix))]
    Err(anyhow!("No installed CLI daemon service on this platform"))
}

/// Whether the auto-start service unit file exists.
pub(super) fn service_unit_installed() -> bool {
    #[cfg(target_os = "macos")]
    {
        launch_agent_path().is_ok_and(|path| path.exists())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        systemd_unit_path().is_ok_and(|path| path.exists())
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn ensure_systemd_user_available() -> Result<()> {
    // Enabling linger can create the user manager needed by a headless SSH
    // account. Keep the call best-effort here: the strict provisioning path
    // verifies the resulting state after installation.
    let _ = run_command("loginctl", &["enable-linger"]);
    for attempt in 0..20 {
        if run_systemctl_user(&["show-environment"]).is_ok_and(|output| output.status.success()) {
            return Ok(());
        }
        if attempt < 19 {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
    Err(anyhow!(
        "systemd user session is not available (no user bus; common in containers, WSL, or SSH accounts without a logind user manager).\n\
         Enable a systemd user session for this account, or run the daemon under your own supervisor instead:\n\
         \x20 openbitfun daemon run"
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn ensure_systemctl_user_success(args: &[&str]) -> Result<()> {
    let output = run_systemctl_user(args)?;
    if output.status.success() {
        return Ok(());
    }
    Err(anyhow!(
        "`systemctl --user {}` failed: {}",
        args.join(" "),
        String::from_utf8_lossy(&output.stderr).trim()
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn install_platform_service(executable: &Path) -> Result<String> {
    ensure_systemd_user_available()?;

    let unit_path = systemd_unit_path()?;
    if let Some(parent) = unit_path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create systemd user directory {}", parent.display()))?;
    }
    std::fs::write(&unit_path, render_systemd_unit(executable))
        .with_context(|| format!("write systemd unit {}", unit_path.display()))?;

    ensure_systemctl_user_success(&["daemon-reload"])?;
    ensure_systemctl_user_success(&["enable", "--now", SYSTEMD_UNIT_NAME])?;

    // Linger keeps the user manager (and therefore the daemon) running without
    // an interactive login session, and starts it at boot. This is what makes
    // the device reachable right after a server reboot.
    let linger_note = match run_command("loginctl", &["enable-linger"]) {
        Ok(output) if output.status.success() => {
            "Linger enabled: the daemon starts at boot without login.".to_string()
        }
        _ => format!(
            "Warning: could not enable linger automatically; run `loginctl enable-linger {}` so the daemon starts at boot.",
            std::env::var("USER").unwrap_or_else(|_| "<user>".to_string())
        ),
    };

    Ok(format!(
        "Installed and started systemd user service {SYSTEMD_UNIT_NAME} ({}).\n{linger_note}",
        unit_path.display()
    ))
}

#[cfg(target_os = "macos")]
fn install_platform_service(executable: &Path) -> Result<String> {
    let plist_path = launch_agent_path()?;
    if let Some(parent) = plist_path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create LaunchAgents directory {}", parent.display()))?;
    }
    std::fs::write(&plist_path, render_launch_agent(executable))
        .with_context(|| format!("write LaunchAgent {}", plist_path.display()))?;

    let uid = unsafe { libc::getuid() };
    let domain = format!("gui/{uid}");
    // Best-effort bootout first so reinstall is idempotent.
    let _ = run_command(
        "launchctl",
        &["bootout", &format!("{domain}/{LAUNCH_AGENT_LABEL}")],
    );
    ensure_success(
        "launchctl",
        &["bootstrap", &domain, &plist_path.to_string_lossy()],
    )?;

    Ok(format!(
        "Installed and started LaunchAgent {LAUNCH_AGENT_LABEL} ({}).",
        plist_path.display()
    ))
}

#[cfg(not(unix))]
fn install_platform_service(_executable: &Path) -> Result<String> {
    Err(anyhow!(
        "daemon auto-start service is not supported on this platform; run `openbitfun daemon run` in a terminal instead"
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn uninstall_platform_service() -> Result<String> {
    let unit_path = systemd_unit_path()?;
    if !unit_path.exists() {
        return Ok("Auto-start service is not installed.".to_string());
    }
    // disable --now stops and disables; ignore failure when already stopped.
    let stopped = run_systemctl_user(&["disable", "--now", SYSTEMD_UNIT_NAME])?;
    if !stopped.status.success() && platform_service_active() != Some(false) {
        return Err(anyhow!(
            "Cannot stop the daemon; service registration was retained"
        ));
    }
    std::fs::remove_file(&unit_path)
        .with_context(|| format!("remove systemd unit {}", unit_path.display()))?;
    let reloaded = run_systemctl_user(&["daemon-reload"])?;
    if !reloaded.status.success() {
        return Err(anyhow!("Service file was removed but systemd reload failed; run systemctl --user daemon-reload"));
    }
    Ok("Stopped and removed the systemd user service.".to_string())
}

#[cfg(target_os = "macos")]
fn uninstall_platform_service() -> Result<String> {
    let plist_path = launch_agent_path()?;
    if !plist_path.exists() {
        return Ok("Auto-start service is not installed.".to_string());
    }
    let uid = unsafe { libc::getuid() };
    let stopped = run_command(
        "launchctl",
        &["bootout", &format!("gui/{uid}/{LAUNCH_AGENT_LABEL}")],
    )?;
    if !stopped.status.success() && platform_service_active() != Some(false) {
        return Err(anyhow!(
            "Cannot stop the LaunchAgent; its definition was retained"
        ));
    }
    std::fs::remove_file(&plist_path)
        .with_context(|| format!("remove LaunchAgent {}", plist_path.display()))?;
    Ok("Stopped and removed the LaunchAgent.".to_string())
}

#[cfg(not(unix))]
fn uninstall_platform_service() -> Result<String> {
    Err(anyhow!(
        "daemon auto-start service is not supported on this platform"
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_service_active() -> Option<bool> {
    let output = run_systemctl_user(&["is-active", SYSTEMD_UNIT_NAME]).ok()?;
    systemd_activity(output.status.success(), &output.stdout)
}

#[cfg(any(test, all(unix, not(target_os = "macos"))))]
fn systemd_activity(success: bool, stdout: &[u8]) -> Option<bool> {
    if success {
        return Some(true);
    }
    match String::from_utf8_lossy(stdout).trim() {
        "inactive" | "failed" | "unknown" => Some(false),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn platform_service_active() -> Option<bool> {
    let uid = unsafe { libc::getuid() };
    let output = run_command(
        "launchctl",
        &["print", &format!("gui/{uid}/{LAUNCH_AGENT_LABEL}")],
    )
    .ok()?;
    if output.status.success() {
        return Some(true);
    }
    // A missing user GUI domain or denied query is an unknown state, not proof
    // that the daemon stopped. Retain its registration in that case.
    run_command("launchctl", &["print", &format!("gui/{uid}")])
        .ok()
        .and_then(|domain| domain.status.success().then_some(false))
}

#[cfg(not(unix))]
fn platform_service_active() -> Option<bool> {
    None
}

/// Install and start the auto-start service. Requires a persisted account
/// session (the daemon logs in from `~/.openbitfun/account_session.enc`).
pub(crate) fn install_service() -> Result<()> {
    ensure_persisted_account_session()?;
    let executable = current_exe_path()?;
    let message = install_platform_service(&executable)?;
    println!("{message}");
    Ok(())
}

fn ensure_persisted_account_session() -> Result<()> {
    match openbitfun_core::service::remote_connect::session_store::load_session() {
        Ok(Some(_)) => Ok(()),
        Ok(None) => {
            Err(anyhow!(
                "not logged in; run `openbitfun`, log in with `/login`, then re-run `openbitfun daemon install`"
            ))
        }
        Err(error) => Err(anyhow!("read account session: {error}")),
    }
}

/// Stop and remove the auto-start service.
pub(crate) fn uninstall_service() -> Result<()> {
    let message = uninstall_platform_service()?;
    println!("{message}");
    Ok(())
}

/// Print daemon liveness and auto-start service status.
pub(crate) fn print_status() -> Result<()> {
    let running = super::pid::is_daemon_running();
    let installed = service_unit_installed();
    let active = platform_service_active();

    println!(
        "daemon process: {}",
        if running { "running" } else { "not running" }
    );
    println!(
        "auto-start service: {}",
        if installed {
            "installed"
        } else {
            "not installed"
        }
    );
    if let Some(active) = active {
        println!(
            "service state: {}",
            if active { "active" } else { "inactive" }
        );
    }
    if !installed && !running {
        println!("hint: `openbitfun daemon install` keeps this device reachable after reboot");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_query_failure_does_not_claim_the_daemon_is_stopped() {
        assert_eq!(systemd_activity(false, b""), None);
        assert_eq!(systemd_activity(false, b"deactivating\n"), None);
        assert_eq!(systemd_activity(false, b"inactive\n"), Some(false));
        assert_eq!(systemd_activity(false, b"failed\n"), Some(false));
        assert_eq!(systemd_activity(true, b"active\n"), Some(true));
    }

    #[test]
    fn systemd_unit_runs_daemon_run_and_restarts_on_failure() {
        let unit = render_systemd_unit(Path::new("/home/u/.local/bin/openbitfun"));
        assert!(unit.contains("ExecStart=/home/u/.local/bin/openbitfun daemon run"));
        assert!(unit.contains("Restart=on-failure"));
        assert!(unit.contains("WantedBy=default.target"));
        assert!(unit.contains("After=network-online.target"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launch_agent_runs_daemon_run_at_load() {
        let plist = render_launch_agent(Path::new("/usr/local/bin/openbitfun"));
        assert!(plist.contains("<string>/usr/local/bin/openbitfun</string>"));
        assert!(plist.contains("<string>run</string>"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(plist.contains(LAUNCH_AGENT_LABEL));
    }
}
