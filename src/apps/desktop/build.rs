fn main() {
    // Keep the shared screen-capture provider optional on macOS older than
    // ScreenCaptureKit (applies to the backend dylib the native runner loads).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
        if std::env::var("OPT_LEVEL").as_deref() == Ok("0") {
            #[cfg(target_os = "macos")]
            configure_debug_unwind_diagnostic();
        }
    }
    println!("cargo:rerun-if-env-changed=OPENBITFUN_UPDATER_PRIMARY_ENDPOINT");
    println!("cargo:rerun-if-env-changed=OPENBITFUN_UPDATER_FALLBACK_ENDPOINT");
}

#[cfg(target_os = "macos")]
fn configure_debug_unwind_diagnostic() {
    // Large unoptimized dylibs can exceed compact unwind's 16 MiB offset range.
    // Keep the full DWARF fallback and panic recovery; omit only this shipping
    // performance diagnostic in debug builds. Older Apple linkers do not know
    // the option, so probe it before emitting it.
    // Build scripts cannot use the runtime process manager. This read-only
    // toolchain probe is compiled only on macOS, never on Windows.
    let supported = std::process::Command::new("xcrun")
        .args(["ld", "-no_warn_eh_frame_too_large", "-v"])
        .output()
        .is_ok_and(|output| output.status.success());
    if supported {
        println!("cargo:rustc-link-arg-cdylib=-Wl,-no_warn_eh_frame_too_large");
    }
}
