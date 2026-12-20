pub mod audio;
pub use audio::unavailable as audio_unavailable;
pub mod clock;
pub mod gst_lib;
pub mod input;
pub mod keymap;
pub mod permissions;
pub mod portal;
pub mod va_encode;
pub mod video;
pub mod x11_capture;
pub mod x11_input;
/// Whether this is an X11 session: an X display and no Wayland compositor. Decided once,
/// when first asked.
pub fn is_x11() -> bool {
    static X11: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *X11.get_or_init(|| {
        let set = |name| std::env::var_os(name).is_some_and(|v| !v.is_empty());
        set("DISPLAY") && !set("WAYLAND_DISPLAY")
    })
}
