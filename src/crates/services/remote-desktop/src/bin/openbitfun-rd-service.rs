//! Native system-level service executable for OpenBitFun Remote Desktop.
//!
//! Runs as:
//! - Windows: `OpenBitFunRemoteDesktopService` (`NT AUTHORITY\SYSTEM`, Session 0)
//! - macOS: `LaunchDaemon` (`root`) + `LaunchAgent` (`LoginWindow` & `Aqua`)
//! - Linux: `systemd` system service (`root`)

#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(err) = openbitfun_remote_desktop::system_service::run_service_cli(&args) {
        eprintln!("openbitfun-rd-service: {err}");
        std::process::exit(1);
    }
}
