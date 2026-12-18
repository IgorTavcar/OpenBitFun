//! Local screen coordinates only. No hooks, event recording or backend commands.
use serde_json::{json, Value};

#[cfg(windows)]
pub(super) fn sample(title: &str) -> Option<Value> {
    use windows::core::PCWSTR;
    use windows::Win32::{
        Foundation::{POINT, RECT},
        UI::{
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
            WindowsAndMessaging::{
                FindWindowExW, GetCursorPos, GetSystemMetrics, GetWindowRect,
                GetWindowThreadProcessId, SM_SWAPBUTTON,
            },
        },
    };

    let title: Vec<_> = title.encode_utf16().chain([0]).collect();
    let mut point = POINT::default();
    // SAFETY: the query only writes to stack out-parameters. The title buffer
    // stays NUL-terminated and alive throughout the lookup.
    unsafe {
        // A locked or switching desktop can temporarily deny the query.
        // Null lets the shell resume after unlock without reopening the pet.
        if GetCursorPos(&mut point).is_err() {
            return Some(Value::Null);
        }
        let button = if GetSystemMetrics(SM_SWAPBUTTON) == 0 {
            VK_LBUTTON
        } else {
            VK_RBUTTON
        };
        let mut result = json!({"x":point.x,"y":point.y,"down":GetAsyncKeyState(button.0.into()) < 0,"pixels":true});
        // A borderless panel can be moving in the system drag loop while NSH
        // still reports its previous bounds. Use the live rect, also avoiding
        // the different virtual-screen origins on mixed-DPI displays.
        let mut after = None;
        while let Ok(hwnd) = FindWindowExW(None, after, PCWSTR::null(), PCWSTR(title.as_ptr())) {
            let mut pid = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            after = Some(hwnd);
            if pid != std::process::id() {
                continue;
            }
            let mut rect = RECT::default();
            let scale = GetDpiForWindow(hwnd) as f64 / 96.0;
            if scale > 0.0 && GetWindowRect(hwnd, &mut rect).is_ok() {
                result["localX"] = json!((point.x - rect.left) as f64 / scale);
                result["localY"] = json!((point.y - rect.top) as f64 / scale);
            }
            break;
        }
        Some(result)
    }
}

#[cfg(target_os = "macos")]
pub(super) fn sample(_: &str) -> Option<Value> {
    use std::ffi::c_void;
    #[repr(C)]
    struct Point {
        x: f64,
        y: f64,
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *const c_void;
        fn CGEventGetLocation(event: *const c_void) -> Point;
        fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(value: *const c_void);
    }
    // SAFETY: read a new event from the combined session and release it once.
    // Quartz and NSH both count points down from the main screen's top left.
    unsafe {
        let event = CGEventCreate(std::ptr::null());
        if event.is_null() {
            return None;
        }
        let point = CGEventGetLocation(event);
        CFRelease(event);
        let down = CGEventSourceButtonState(0, 0);
        Some(json!({"x":point.x,"y":point.y,"down":down}))
    }
}

#[cfg(target_os = "linux")]
pub(super) fn sample(_: &str) -> Option<Value> {
    use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};
    #[link(name = "X11")]
    extern "C" {
        fn XOpenDisplay(name: *const c_char) -> *mut c_void;
        fn XCloseDisplay(display: *mut c_void) -> c_int;
        fn XDefaultRootWindow(display: *mut c_void) -> c_ulong;
        fn XQueryPointer(
            display: *mut c_void,
            window: c_ulong,
            root: *mut c_ulong,
            child: *mut c_ulong,
            x: *mut c_int,
            y: *mut c_int,
            local_x: *mut c_int,
            local_y: *mut c_int,
            mask: *mut c_uint,
        ) -> c_int;
    }
    struct Display(*mut c_void);
    impl Drop for Display {
        fn drop(&mut self) {
            // SAFETY: this thread owns the display until thread exit.
            unsafe {
                XCloseDisplay(self.0);
            }
        }
    }
    thread_local! {
        static DISPLAY: Option<Display> = {
            // Wayland has no desktop-wide pointer. Do not read an unrelated XWayland cursor.
            if std::env::var_os("WAYLAND_DISPLAY").is_some() && std::env::var("GDK_BACKEND").as_deref() != Ok("x11") {
                None
            } else {
                // SAFETY: null selects the default X display.
                let display = unsafe { XOpenDisplay(std::ptr::null()) };
                (!display.is_null()).then(|| Display(display))
            }
        };
    }
    DISPLAY.with(|display| {
        let display = display.as_ref()?.0;
        let (mut root, mut child, mut x, mut y, mut lx, mut ly, mut mask) = (0, 0, 0, 0, 0, 0, 0);
        // SAFETY: a thread-local live display and distinct stack out-parameters.
        let ok = unsafe {
            XQueryPointer(
                display,
                XDefaultRootWindow(display),
                &mut root,
                &mut child,
                &mut x,
                &mut y,
                &mut lx,
                &mut ly,
                &mut mask,
            )
        };
        (ok != 0).then(|| json!({"x":x,"y":y,"down":mask & (1 << 8) != 0,"pixels":true}))
    })
}
