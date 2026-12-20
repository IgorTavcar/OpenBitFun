//! Interactive Win32/WGC regression, using only this test process's own windows.
use super::find_default_window_for_pid;
use crate::computer_use::{control_session, windows_wgc_capture};
use openbitfun_agent_tools::computer_use_control::ControlMode;
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::*;

struct Fixture {
    main: usize,
    companion: usize,
    popup: Option<usize>,
    received: std::sync::mpsc::Receiver<(usize, u32, usize, isize)>,
    thread_id: u32,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Fixture {
    fn start(with_popup: bool) -> Self {
        let (record, received) = std::sync::mpsc::channel();
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        let thread = std::thread::spawn(move || unsafe {
            let _dpi = crate::computer_use::windows_dpi::physical_pixels().unwrap();
            struct Window(HWND);
            impl Drop for Window {
                fn drop(&mut self) {
                    unsafe {
                        let _ = DestroyWindow(self.0);
                    }
                }
            }
            let main = Window(
                CreateWindowExW(
                    WS_EX_APPWINDOW,
                    w!("STATIC"),
                    w!("OpenBitFun WGC main fixture"),
                    WS_OVERLAPPEDWINDOW,
                    40,
                    40,
                    640,
                    480,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap(),
            );
            // Same process and window class; topmost, but deliberately not a
            // TOOLWINDOW. This matches the important distinction in issue #3291.
            let companion = Window(
                CreateWindowExW(
                    WS_EX_APPWINDOW | WS_EX_TOPMOST,
                    w!("STATIC"),
                    w!("OpenBitFun WGC companion fixture"),
                    WS_OVERLAPPEDWINDOW,
                    400,
                    100,
                    288,
                    114,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap(),
            );
            let _ = ShowWindow(main.0, SW_SHOWNOACTIVATE);
            let _ = ShowWindow(companion.0, SW_SHOWNOACTIVATE);
            let popup = with_popup.then(|| {
                let popup = Window(
                    CreateWindowExW(
                        WS_EX_NOACTIVATE,
                        w!("STATIC"),
                        w!("OpenBitFun popup fixture"),
                        WS_POPUP,
                        100,
                        130,
                        160,
                        100,
                        Some(main.0),
                        None,
                        None,
                        None,
                    )
                    .unwrap(),
                );
                let _ = ShowWindow(popup.0, SW_SHOWNOACTIVATE);
                popup
            });
            send.send((
                main.0 .0 as usize,
                companion.0 .0 as usize,
                popup.as_ref().map(|window| window.0 .0 as usize),
                GetCurrentThreadId(),
            ))
            .unwrap();
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).0 > 0 {
                if with_popup
                    && matches!(
                        message.message,
                        WM_LBUTTONDOWN | WM_LBUTTONUP | WM_MOUSEWHEEL
                    )
                {
                    let _ = record.send((
                        message.hwnd.0 as usize,
                        message.message,
                        message.wParam.0,
                        message.lParam.0,
                    ));
                }
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        });
        let (main, companion, popup, thread_id) = receive
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("fixture windows must initialize");
        Self {
            main,
            companion,
            popup,
            received,
            thread_id,
            thread: Some(thread),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        unsafe {
            let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[test]
#[ignore = "requires an interactive Windows 10 1903+ desktop with WGC"]
fn default_window_captures_main_beside_topmost_companion() {
    let foreground = unsafe { GetForegroundWindow() };
    let fixture = Fixture::start(false);
    let pid = std::process::id();
    let inventory = super::enumerate_windows(false);
    let position = |handle| {
        inventory
            .iter()
            .position(|window| window.hwnd == handle)
            .unwrap()
    };
    assert!(position(fixture.companion) < position(fixture.main));
    let target = find_default_window_for_pid(pid).expect("default content window");
    assert_eq!(target.0 as usize, fixture.main);

    const OWNER: &str = "windows-default-window-fixture";
    control_session::start(OWNER, ControlMode::Observe).unwrap();
    struct Stop;
    impl Drop for Stop {
        fn drop(&mut self) {
            let _ = control_session::stop(Some(OWNER), "fixture_complete");
        }
    }
    let _stop = Stop;
    let mut lease = control_session::acquire(OWNER, "get_app_state").unwrap();
    let target_id = format!("pid:{pid}/window:{}", fixture.main);
    control_session::bind_target(target_id.clone()).unwrap();
    let (pixels, width, height, _) = windows_wgc_capture::capture_window_bgra(target).unwrap();
    assert!(width > 288 && height > 114, "must capture the main window");
    assert_eq!(pixels.len(), width as usize * height as usize * 4);
    // A static HWND need not enqueue another WGC frame after each read.
    for _ in 0..3 {
        let (next, next_width, next_height, _) =
            windows_wgc_capture::capture_window_bgra(target).unwrap();
        assert_eq!((next_width, next_height), (width, height));
        assert_eq!(next.len(), pixels.len());
    }
    assert_eq!(
        control_session::snapshot().target.as_deref(),
        Some(target_id.as_str())
    );
    // Capture admission must not let a different HWND replace the bound window.
    let wrong_target = windows_wgc_capture::capture_window_bgra(HWND(fixture.companion as *mut _))
        .unwrap_err()
        .to_string();
    assert!(
        wrong_target.contains("CONTROL_TARGET_CHANGED"),
        "{wrong_target}"
    );
    assert_eq!(unsafe { GetForegroundWindow() }, foreground);
    lease.complete();
}

#[test]
#[ignore = "requires an interactive Windows desktop with DWM"]
fn directed_pointer_reaches_only_the_owned_popup_and_respects_stop() {
    use crate::computer_use::{windows_bg_input, windows_dpi, windows_overlay};
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    let _dpi = windows_dpi::physical_pixels().unwrap();
    let fixture = Fixture::start(true);
    let main = HWND(fixture.main as *mut _);
    let popup = HWND(fixture.popup.unwrap() as *mut _);
    let foreground = unsafe { GetForegroundWindow() };
    let mut pt = POINT { x: 36, y: 25 };
    assert!(unsafe { ClientToScreen(popup, &mut pt) }.as_bool());
    assert_eq!(windows_overlay::pointer_root(main, pt.x, pt.y), popup);
    const OWNER: &str = "windows-directed-popup-fixture";
    control_session::start(OWNER, ControlMode::Background).unwrap();
    struct Stop;
    impl Drop for Stop {
        fn drop(&mut self) {
            let _ = control_session::stop(Some(OWNER), "fixture_complete");
        }
    }
    let _stop = Stop;
    let mut lease = control_session::acquire(OWNER, "app_batch").unwrap();
    control_session::bind_target(format!(
        "pid:{}/window:{}",
        std::process::id(),
        fixture.main
    ))
    .unwrap();

    let click = |hwnd| windows_bg_input::post_click_screen(hwnd, pt.x, pt.y, "left", 1, &[]);
    assert!(click(HWND(fixture.companion as *mut _)).is_err());
    click(main).unwrap();
    windows_bg_input::post_scroll_screen(main, pt.x, pt.y, 0, 120).unwrap();
    for expected in [WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEWHEEL] {
        let (to, message, keys, position) = fixture
            .received
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        assert_eq!((to, message), (popup.0 as usize, expected));
        let point = ((position as i16) as i32, ((position >> 16) as i16) as i32);
        if expected == WM_MOUSEWHEEL {
            assert_eq!(point, (pt.x, pt.y));
            assert_eq!((keys >> 16) as i16, -120);
        } else {
            assert_eq!(point, (36, 25));
        }
    }
    assert_eq!(unsafe { GetForegroundWindow() }, foreground);
    // Stop while DOWN is held, long before the next scheduled drag sample.
    // The original recipient must get exactly one cleanup UP at the last
    // posted point, with no further moves to the planned destination.
    let token = control_session::dispatch_token();
    let root = fixture.main;
    let drag = std::thread::spawn(move || {
        control_session::with_token(token, || {
            windows_bg_input::post_drag_screen(
                HWND(root as *mut _),
                pt.x,
                pt.y,
                pt.x + 10,
                pt.y,
                10_000,
                2,
                "left",
            )
            .unwrap_err()
            .to_string()
        })
    });
    let timeout = std::time::Duration::from_secs(2);
    let (to, message, _, start) = fixture.received.recv_timeout(timeout).unwrap();
    assert_eq!((to, message), (popup.0 as usize, WM_LBUTTONDOWN));
    control_session::stop(Some(OWNER), "user_stopped").unwrap();
    let (to, message, _, end) = fixture.received.recv_timeout(timeout).unwrap();
    assert_eq!((to, message, end), (popup.0 as usize, WM_LBUTTONUP, start));
    assert!(drag.join().unwrap().contains("INPUT_OUTCOME_UNKNOWN"));
    assert!(click(main).is_err());
    assert!(fixture
        .received
        .recv_timeout(std::time::Duration::from_millis(100))
        .is_err());
    lease.complete();
}
