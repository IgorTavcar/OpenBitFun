//! Injects client input with SendInput: keys as scan codes (so they follow the computer's
//! keyboard layout, like a real keyboard), the pointer in absolute desktop coordinates.
//! Windows refuses injected input into elevated windows (UIPI) and the secure desktop
//! (UAC prompts, the lock screen) unless the host itself runs elevated.
//!
//! A pen (an iPad's Pencil) is injected as a pen, with pressure and tilt, through a
//! synthetic pointer device (Windows 10 1809 and later): while it's near the screen, the
//! pointer moves and left button that follow are its hover and touches. Without one it
//! works as a mouse.
//! Native touch is enabled explicitly on a separate synthetic device.

mod touch;

use std::collections::HashSet;

use glass_proto::InputEvent as Ev;
use windows::Win32::Foundation::{ERROR_NOT_READY, POINT};
use windows::Win32::UI::Controls::{
    CreateSyntheticPointerDevice, DestroySyntheticPointerDevice, HSYNTHETICPOINTERDEVICE, POINTER_FEEDBACK_DEFAULT,
    POINTER_TYPE_INFO, POINTER_TYPE_INFO_0,
};
use windows::Win32::UI::Input::Pointer::{
    InjectSyntheticPointerInput, POINTER_BUTTON_CHANGE_TYPE, POINTER_FLAGS, POINTER_INFO, POINTER_PEN_INFO,
    POINTER_FLAG_CANCELED, POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT, POINTER_FLAG_INRANGE, POINTER_FLAG_UP,
    POINTER_FLAG_UPDATE, POINTER_TOUCH_INFO,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyboardLayout, MapVirtualKeyExW, MAPVK_VK_TO_VSC_EX,
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT, SendInput, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowThreadProcessId,
    GetCursorPos, GetSystemMetrics, PEN_FLAG_NONE, PEN_MASK_PRESSURE, PEN_MASK_ROTATION, PEN_MASK_TILT_X, PEN_MASK_TILT_Y, PT_PEN,
    PT_TOUCH, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

use super::convert::{PenPhase, pen_frame};
use super::keymap::{self, Key, LEFT_CTRL, LEFT_WIN, RIGHT_WIN, V};
use super::video::{self, Rect};

/// The viewer already converts to the selected display's logical points
/// (physical width / effective scale). Do not apply the primary DPI again.
const WHEEL_UNITS_PER_POINT: f32 = 120.0 / 40.0;

fn pixel(r: Rect, x: f32, y: f32) -> (i32, i32) {
    let axis = |origin: f64, span: f64, v: f32| {
        (origin + (v.clamp(0.0, 1.0) as f64 * span).floor().min((span - 1.0).max(0.0))) as i32
    };
    (axis(r.x, r.w, x), axis(r.y, r.h, y))
}

fn inside(r: Rect, (x, y): (i32, i32)) -> bool {
    (r.x..r.x + r.w).contains(&(x as f64)) && (r.y..r.y + r.h).contains(&(y as f64))
}

/// Windows needs no grant to send input to the user's own (non-elevated) windows.
pub fn has_accessibility() -> bool {
    true
}

pub struct Injector {
    /// The streamed displays, by stream number. Their rects are looked up for each move:
    /// displays can be moved, turned or plugged in while streaming.
    displays: Vec<u32>,
    held: HashSet<Key>,
    buttons: [bool; 3],
    /// Wheel movement too small to send yet (vertical, horizontal), in wheel units.
    wheel: (f32, f32),
    /// A streamed window's rect, which absolute moves map to instead of a display.
    window: Option<Rect>,
    /// The pen's latest state, while it's near the screen.
    pen: Option<Pen>,
    pen_device: PenDevice,
    touch_device: Option<Device>,
    touches: touch::Contacts,
    /// Where the pointer was last put (desktop pixels): where pen frames go.
    at: Option<(i32, i32)>,
    /// A paste lifted and restored the Windows key (⌘ from a Mac viewer): letting it go now,
    /// with nothing pressed in between, would open Start.
    mask_win: bool,
    /// When the keys now down went down: each is held a few milliseconds before it's let go.
    pressed: std::collections::HashMap<Key, std::time::Instant>,
    /// When a key other than a modifier last went down or up.
    last_key: Option<std::time::Instant>,
}

/// An unassigned virtual key, tapped so a Windows key let go doesn't open Start (as
/// AutoHotkey does).
const MASK: Key = Key::Vk(0xE8);

/// The shortest a key is held down for.
const MIN_HOLD: std::time::Duration = std::time::Duration::from_millis(8);

/// After each character typed as a Unicode key event, for the app to read it.
const UNICODE_GAP: std::time::Duration = std::time::Duration::from_millis(40);

/// One complete Unicode scalar, including both surrogate units, followed by its releases.
fn unicode_inputs(ch: char) -> Vec<INPUT> {
    let mut buf = [0u16; 2];
    let units = ch.encode_utf16(&mut buf);
    units.iter().map(|&u| keyboard_input(0, u, KEYEVENTF_UNICODE))
        .chain(units.iter().map(|&u| keyboard_input(0, u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)))
        .collect()
}

fn tap(key: Key) {
    send(&[keyboard(key, true)]);
    std::thread::sleep(MIN_HOLD);
    send(&[keyboard(key, false)]);
    settle();
}

/// How long a modifier stays down after the last key pressed with it.
const MODIFIER_TAIL: std::time::Duration = std::time::Duration::from_millis(30);

/// Owned handle to one synthetic pen or touchscreen.
struct Device(HSYNTHETICPOINTERDEVICE);

// SAFETY: a process-wide handle, not tied to the thread that made it; the injector using
// it is behind a mutex.
unsafe impl Send for Device {}

impl Drop for Device {
    fn drop(&mut self) {
        // SAFETY: made by this injector and never shared or duplicated.
        unsafe { DestroySyntheticPointerDevice(self.0) };
    }
}

fn inject_touch(device: &Device, contacts: &[touch::Contact]) -> bool {
    let mut pointers = [POINTER_TYPE_INFO::default(); touch::LIMIT];
    for (slot, contact) in pointers.iter_mut().zip(contacts) {
        let flags = match contact.phase {
            touch::Phase::Down => POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
            touch::Phase::Update => POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
            touch::Phase::Up => POINTER_FLAG_UP,
            touch::Phase::Cancel => POINTER_FLAG_UP | POINTER_FLAG_CANCELED,
        };
        let (x, y) = contact.position;
        *slot = POINTER_TYPE_INFO {
            r#type: PT_TOUCH,
            Anonymous: POINTER_TYPE_INFO_0 {
                touchInfo: POINTER_TOUCH_INFO {
                    pointerInfo: POINTER_INFO {
                        pointerType: PT_TOUCH,
                        pointerId: contact.id,
                        pointerFlags: flags,
                        ptPixelLocation: POINT { x, y },
                        ..Default::default()
                    },
                    ..Default::default()
                },
            },
        };
    }
    // Win32 may reject consecutive frames in the same clock tick. Retry
    // exactly that frame once, never retry permission or desktop failures.
    let inject = || {
        // SAFETY: a live PT_TOUCH device and a bounded, nonempty array of
        // initialized PT_TOUCH records borrowed for this synchronous call.
        unsafe { InjectSyntheticPointerInput(device.0, &pointers[..contacts.len()]) }
    };
    let mut result = inject();
    if matches!(&result, Err(e) if e.code() == ERROR_NOT_READY.to_hresult()) {
        std::thread::sleep(std::time::Duration::from_millis(1));
        result = inject();
    }
    if let Err(error) = result {
        tracing::debug!("input: touch not injected: {error}");
        return false;
    }
    true
}

/// From `InputEvent::Pen`.
#[derive(Clone, Copy)]
struct Pen {
    pressure: f32,
    tilt: (i8, i8),
    twist: f32,
}

enum PenDevice {
    Untried,
    Ready(Device),
    /// Too old a Windows, or refused: the pen stays a mouse.
    Unavailable,
}

impl Injector {
    pub fn new(display: u32) -> Self {
        let mut this = Self {
            displays: Vec::new(),
            held: HashSet::new(),
            buttons: [false; 3],
            wheel: (0.0, 0.0),
            window: None,
            pen: None,
            pen_device: PenDevice::Untried,
            touch_device: None,
            touches: touch::Contacts::default(),
            at: None,
            mask_win: false,
            pressed: std::collections::HashMap::new(),
            last_key: None,
        };
        this.set_displays(&[display]);
        this
    }

    pub fn set_displays(&mut self, displays: &[u32]) {
        self.release_all();
        self.displays = displays.to_vec();
        self.at = None;
        self.wheel = (0.0, 0.0);
        self.window = None;
    }

    /// Resolve the foreground application's A-Z shortcuts, not the helper
    /// thread's input language. MapVirtualKeyExW leaves dead-key state alone.
    pub fn shortcut_keys(&self) -> [Option<u16>; 26] {
        // SAFETY: read-only queries. These handles are borrowed, never owned.
        let (window, thread, layout) = unsafe {
            let window = GetForegroundWindow();
            if window.is_invalid() {
                return [None; 26];
            }
            let thread = GetWindowThreadProcessId(window, None);
            if thread == 0 {
                return [None; 26];
            }
            (window, thread, GetKeyboardLayout(thread))
        };
        if layout.is_invalid() {
            return [None; 26];
        }
        let keys = std::array::from_fn(|index| {
            // SAFETY: a valid borrowed input locale and an ASCII letter VK.
            let scan = unsafe { MapVirtualKeyExW(u32::from(b'A') + index as u32, MAPVK_VK_TO_VSC_EX, Some(layout)) };
            keymap::shortcut_position(scan)
        });
        // A hotkey can change languages without changing windows.
        // SAFETY: read-only queries, no dereference of a closed window.
        if unsafe { GetForegroundWindow() == window && GetKeyboardLayout(thread) == layout } {
            keys
        } else {
            [None; 26]
        }
    }

    fn on_selected_display(&self) -> bool {
        let [id] = self.displays.as_slice() else { return true };
        let Some(r) = self.window.or_else(|| video::rect_of(*id)) else { return false };
        if self.pen_ready() {
            return self.at.is_some_and(|p| inside(r, p));
        }
        let mut p = POINT::default();
        // SAFETY: the destination is a live POINT. A stale or inaccessible
        // cursor must not click the previously selected display.
        unsafe { GetCursorPos(&mut p) }.is_ok() && inside(r, (p.x, p.y))
    }

    /// Moves the pointer to `x`, `y` (0..1) of the rectangle `r` (desktop pixels), as the
    /// pen when it's near.
    fn move_in(&mut self, r: Rect, x: f32, y: f32) {
        let (gx, gy) = pixel(r, x, y);
        self.at = Some((gx, gy));
        if self.pen_ready() {
            self.pen_frame(if self.buttons[0] { PenPhase::Drag } else { PenPhase::Hover });
            return;
        }
        let (ax, ay) = absolute(gx as f64, gy as f64, virtual_screen());
        send(&[mouse(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)]);
    }

    /// Moves the pointer to a point in desktop pixels, mapped across the virtual screen.
    /// Used by the secure-desktop helper, which gets already-mapped coordinates from the
    /// host (it has no streamed-display rects of its own). See `windows::secure`.
    pub fn move_abs(&mut self, x: i32, y: i32) {
        self.cancel_touch();
        // This helper receives host-mapped coordinates without a display list.
        self.displays.clear();
        self.at = Some((x, y));
        if self.pen_ready() {
            self.pen_frame(if self.buttons[0] { PenPhase::Drag } else { PenPhase::Hover });
            return;
        }
        let (ax, ay) = absolute(x as f64, y as f64, virtual_screen());
        send(&[mouse(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)]);
    }

    /// Only advertise native touch after Windows has accepted this device.
    pub fn enable_touch(&mut self) -> bool {
        self.cancel_touch();
        if self.touch_device.is_some() {
            return true;
        }
        // SAFETY: the returned process-local device is owned by this injector.
        match unsafe { CreateSyntheticPointerDevice(PT_TOUCH, touch::LIMIT as u32, POINTER_FEEDBACK_DEFAULT) } {
            Ok(handle) => {
                self.touch_device = Some(Device(handle));
                true
            }
            Err(error) => {
                tracing::debug!("input: native touch unavailable: {error}");
                false
            }
        }
    }

    /// A full snapshot for the one selected monitor. Never route a stale
    /// contact to a replacement monitor, streamed window or mouse cursor.
    pub fn touch_frame(&mut self, contacts: &[(u8, f32, f32)], cancelled: bool) -> bool {
        if self.touch_device.is_none() {
            return false;
        }
        let layout = match self.displays.as_slice() {
            [id] if !cancelled && self.window.is_none() => video::rect_of(*id).map(|r| (r, virtual_screen())),
            _ => None,
        };
        if !cancelled && !contacts.is_empty() && self.touches.can_start() {
            self.release_pointers();
        }
        let Some(device) = self.touch_device.as_ref() else { return false };
        if self.touches.apply(layout, contacts, cancelled, |frame| inject_touch(device, frame)) {
            return true;
        }
        // Do not retry a failed finger-down on a different input surface.
        self.touch_device = None;
        false
    }

    fn cancel_touch(&mut self) {
        if let Some(device) = self.touch_device.as_ref()
            && !self.touches.interrupt(|frame| inject_touch(device, frame))
        {
            self.touch_device = None;
        }
    }

    /// The pen is near and can be injected as a pen.
    fn pen_ready(&self) -> bool {
        self.pen.is_some() && matches!(self.pen_device, PenDevice::Ready(_))
    }

    /// Makes the synthetic pen the first time one comes near.
    fn ensure_pen_device(&mut self) {
        if !matches!(self.pen_device, PenDevice::Untried) {
            return;
        }
        // SAFETY: plain call; the device is destroyed on drop.
        self.pen_device = match unsafe { CreateSyntheticPointerDevice(PT_PEN, 1, POINTER_FEEDBACK_DEFAULT) } {
            Ok(d) => PenDevice::Ready(Device(d)),
            Err(e) => {
                tracing::info!("input: no pen injection ({e}); the pen works as a mouse");
                PenDevice::Unavailable
            }
        };
    }

    /// One pen frame at the pointer, with the pen's pressure and tilt.
    fn pen_frame(&self, phase: PenPhase) {
        let (PenDevice::Ready(device), Some(pen), Some(point)) = (&self.pen_device, self.pen, self.at) else {
            return;
        };
        let Some((x, y)) = touch::location(virtual_screen(), point) else { return };
        let f = pen_frame(phase, pen.pressure, pen.tilt, pen.twist);
        let info = POINTER_TYPE_INFO {
            r#type: PT_PEN,
            Anonymous: POINTER_TYPE_INFO_0 {
                penInfo: POINTER_PEN_INFO {
                    pointerInfo: POINTER_INFO {
                        pointerType: PT_PEN,
                        pointerFlags: POINTER_FLAGS(f.flags),
                        ptPixelLocation: POINT { x, y },
                        ButtonChangeType: POINTER_BUTTON_CHANGE_TYPE(f.button_change),
                        ..Default::default()
                    },
                    penFlags: PEN_FLAG_NONE,
                    penMask: PEN_MASK_PRESSURE | PEN_MASK_ROTATION | PEN_MASK_TILT_X | PEN_MASK_TILT_Y,
                    pressure: f.pressure,
                    rotation: f.rotation,
                    tiltX: f.tilt_x,
                    tiltY: f.tilt_y,
                },
            },
        };
        // SAFETY: a live device and one fully initialized pen frame.
        if let Err(e) = unsafe { InjectSyntheticPointerInput(device.0, &[info]) } {
            // Blocked like SendInput (an elevated window, the secure desktop), or a frame
            // out of sequence.
            tracing::debug!("input: pen {phase:?} not injected: {e}");
        }
    }

    pub fn handle(&mut self, ev: Ev) {
        // Modifier keys may be held across an entire touch gesture.
        if !matches!(ev, Ev::KeyDown { .. } | Ev::KeyUp { .. }) {
            self.cancel_touch();
        }
        match ev {
            Ev::MouseDown { .. } | Ev::Scroll { .. } if !self.on_selected_display() => {}
            Ev::MouseUp { button } if self.buttons.get(button as usize) != Some(&true) => {}
            Ev::MouseMove { x, y, stream } => {
                let display = self.displays.get(stream as usize);
                let Some(r) = self.window.or_else(|| display.and_then(|&id| video::rect_of(id))) else {
                    return;
                };
                self.move_in(r, x, y);
            }
            // Relative: what games and 3D apps reading raw input want.
            Ev::MouseMoveBy { dx, dy } => send(&[mouse(dx.round() as i32, dy.round() as i32, 0, MOUSEEVENTF_MOVE)]),
            // Routed to crate::gamepad by the server, never here; text goes to type_text.
            Ev::Gamepad { .. } | Ev::Text { .. } => {}
            Ev::Pen { near, pressure, tilt_x, tilt_y, twist } => {
                let was_near = self.pen.is_some();
                if near {
                    self.ensure_pen_device();
                    self.pen = Some(Pen { pressure, tilt: (tilt_x, tilt_y), twist });
                    if !was_near && self.pen_ready() {
                        // A button held as a mouse ends before the pen takes over.
                        if self.buttons[0] {
                            self.buttons[0] = false;
                            send(&[mouse(0, 0, 0, MOUSEEVENTF_LEFTUP)]);
                        }
                        self.pen_frame(PenPhase::Hover);
                    }
                } else if was_near {
                    self.pen_leaves();
                }
            }
            Ev::MouseDown { button: 0 } | Ev::MouseUp { button: 0 } if self.pen_ready() => {
                let down = matches!(ev, Ev::MouseDown { .. });
                if down != self.buttons[0] {
                    self.buttons[0] = down;
                    self.pen_frame(if down { PenPhase::Down } else { PenPhase::Up });
                }
            }
            Ev::MouseDown { button } | Ev::MouseUp { button } => {
                self.local_button(button, matches!(ev, Ev::MouseDown { .. }));
            }
            Ev::Scroll { dx, dy } => {
                // DOM: +dy scrolls down, +dx right. Windows: +wheel scrolls up, +hwheel right.
                let k = WHEEL_UNITS_PER_POINT;
                self.wheel.0 -= dy * k;
                self.wheel.1 += dx * k;
                let (v, h) = (self.wheel.0.trunc(), self.wheel.1.trunc());
                self.wheel.0 -= v;
                self.wheel.1 -= h;
                let mut inputs = Vec::new();
                if v != 0.0 {
                    inputs.push(mouse(0, 0, v as i32 as u32, MOUSEEVENTF_WHEEL));
                }
                if h != 0.0 {
                    inputs.push(mouse(0, 0, h as i32 as u32, MOUSEEVENTF_HWHEEL));
                }
                send(&inputs);
            }
            Ev::KeyDown { keycode } | Ev::KeyUp { keycode } => {
                let down = matches!(ev, Ev::KeyDown { .. });
                let Some(key) = keymap::to_key(keycode) else {
                    tracing::debug!("input: no Windows key for {keycode:#x}");
                    return;
                };
                tracing::trace!("input: key {keycode:#x} {}", if down { "down" } else { "up" });
                let win = key == LEFT_WIN || key == RIGHT_WIN;
                if !down && win && std::mem::take(&mut self.mask_win) {
                    send(&[keyboard(MASK, true), keyboard(MASK, false)]);
                } else if down && !win {
                    self.mask_win = false;
                }
                if down {
                    self.held.insert(key);
                    self.pressed.insert(key, std::time::Instant::now());
                } else {
                    self.held.remove(&key);
                    // A press and release arriving together (bunched up on the network, or
                    // from a script) can reach the app too fast to type: in the VM, Notepad
                    // dropped about one key in ten let go within a millisecond.
                    if let Some(at) = self.pressed.remove(&key) {
                        let held = at.elapsed();
                        if held < MIN_HOLD {
                            std::thread::sleep(MIN_HOLD - held);
                        }
                    }
                    // A modifier stays down a moment after the key it went with: an app
                    // waking from idle can read the modifiers late, and Ctrl+A let go at
                    // once typed "a" in Notepad.
                    if is_modifier(key)
                        && let Some(at) = self.last_key
                    {
                        let since = at.elapsed();
                        if since < MODIFIER_TAIL {
                            std::thread::sleep(MODIFIER_TAIL - since);
                        }
                    }
                }
                if !is_modifier(key) {
                    self.last_key = Some(std::time::Instant::now());
                }
                send(&[keyboard(key, down)]);
                if is_modifier(key) {
                    settle();
                }
            }
        }
    }

    /// Pastes with Ctrl+V. The client triggers this from ⌘V, which arrives here as the
    /// Windows key, so that's lifted for the paste and restored after.
    pub fn paste(&mut self) {
        self.cancel_touch();
        tracing::trace!("input: paste (Ctrl+V)");
        let wins: Vec<Key> = [LEFT_WIN, RIGHT_WIN].into_iter().filter(|k| self.held.contains(k)).collect();
        if !wins.is_empty() {
            send(&[keyboard(MASK, true), keyboard(MASK, false)]);
            self.mask_win = true;
        }
        send(&wins.iter().map(|&k| keyboard(k, false)).collect::<Vec<_>>());
        // A Ctrl the viewer is holding (Ctrl+V from a PC) stays down: letting it go here
        // would make the next key typed with it plain.
        let ctrl_held = self.held.contains(&LEFT_CTRL) || self.held.contains(&keymap::RIGHT_CTRL);
        if !ctrl_held {
            send(&[keyboard(LEFT_CTRL, true)]);
            settle();
        }
        send(&[keyboard(V, true)]);
        std::thread::sleep(MIN_HOLD);
        send(&[keyboard(V, false)]);
        if !ctrl_held {
            std::thread::sleep(MODIFIER_TAIL);
            send(&[keyboard(LEFT_CTRL, false)]);
        }
        send(&wins.iter().map(|&k| keyboard(k, true)).collect::<Vec<_>>());
    }

    /// A mouse button, through this process's own SendInput.
    fn local_button(&mut self, button: u8, down: bool) {
        let flags = match (button, down) {
            (0, true) => MOUSEEVENTF_LEFTDOWN,
            (0, false) => MOUSEEVENTF_LEFTUP,
            (1, true) => MOUSEEVENTF_MIDDLEDOWN,
            (1, false) => MOUSEEVENTF_MIDDLEUP,
            (2, true) => MOUSEEVENTF_RIGHTDOWN,
            (2, false) => MOUSEEVENTF_RIGHTUP,
            _ => return,
        };
        self.buttons[button as usize] = down;
        send(&[mouse(0, 0, 0, flags)]);
    }

    /// The pen lifts (if touching) and goes out of range.
    fn pen_leaves(&mut self) {
        if self.pen_ready() {
            if self.buttons[0] {
                self.buttons[0] = false;
                self.pen_frame(PenPhase::Up);
            }
            self.pen_frame(PenPhase::Leave);
        }
        self.pen = None;
    }

    fn release_pointers(&mut self) {
        if self.pen.is_some() {
            self.pen_leaves();
        }
        for button in 0..3u8 {
            // Not through `handle`: it calls this while `routing` is still out of date, and
            // would come straight back here.
            if self.buttons[button as usize] {
                self.local_button(button, false);
            }
        }
    }

    /// Release everything injected by this session.
    pub fn release_all(&mut self) {
        self.cancel_touch();
        self.release_pointers();
        // A Windows key let go by a paste and pressed again: letting it go now would open Start.
        if std::mem::take(&mut self.mask_win) && (self.held.contains(&LEFT_WIN) || self.held.contains(&RIGHT_WIN)) {
            send(&[keyboard(MASK, true), keyboard(MASK, false)]);
        }
        self.pressed.clear();
        let keys: Vec<INPUT> = std::mem::take(&mut self.held).into_iter().map(|k| keyboard(k, false)).collect();
        send(&keys);
    }
}

/// The bounding box of every display (what absolute SendInput coordinates span).
fn virtual_screen() -> Rect {
    // SAFETY: plain queries.
    unsafe {
        Rect {
            x: GetSystemMetrics(SM_XVIRTUALSCREEN) as f64,
            y: GetSystemMetrics(SM_YVIRTUALSCREEN) as f64,
            w: GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1) as f64,
            h: GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1) as f64,
        }
    }
}

/// Desktop pixels → SendInput's 0..65535 across the virtual screen (pixel centres).
fn absolute(gx: f64, gy: f64, screen: Rect) -> (i32, i32) {
    let scale = |v: f64, origin: f64, size: f64| (((v - origin + 0.5) * 65536.0 / size).floor() as i32).clamp(0, 65535);
    (scale(gx, screen.x, screen.w), scale(gy, screen.y, screen.h))
}

fn mouse(dx: i32, dy: i32, data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn keyboard(key: Key, down: bool) -> INPUT {
    let up = if down { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_KEYUP };
    let (vk, scan, flags) = match key {
        // Modifiers go as virtual keys (with their scan code): while any low-level keyboard
        // hook is installed (ours for privacy mode and agents, or another app's), Windows
        // drops the modifier state of scan-code-only modifiers, so Shift+H types "h".
        Key::Scan(code, extended) if let Some(vk) = modifier_vk(code, extended) => {
            (vk, code, up | if extended { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) })
        }
        Key::Scan(code, extended) => (
            0,
            code,
            KEYEVENTF_SCANCODE | up | if extended { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) },
        ),
        Key::Vk(vk) => (vk, 0, up),
    };
    keyboard_input(vk, scan, flags)
}

fn is_modifier(key: Key) -> bool {
    matches!(key, Key::Scan(code, extended) if modifier_vk(code, extended).is_some())
}

/// Gives a modifier's press or release time to take hold before the next key: keys
/// injected a fraction of a millisecond after Shift or Ctrl can reach the app before the
/// modifier change does (in the Windows VM, Shift+H typed "h", Shift released early typed
/// "I", and paste typed "v"). Keystrokes that arrive bunched together, as they can over a
/// network, would do the same.
fn settle() {
    std::thread::sleep(std::time::Duration::from_millis(5));
}

/// The left/right virtual key of a modifier's scan code (same on every layout).
fn modifier_vk(scan: u16, extended: bool) -> Option<u16> {
    Some(match (scan, extended) {
        (0x2A, false) => 0xA0, // left Shift
        (0x36, false) => 0xA1, // right Shift
        (0x1D, false) => 0xA2, // left Ctrl
        (0x1D, true) => 0xA3,  // right Ctrl
        (0x38, false) => 0xA4, // left Alt
        (0x38, true) => 0xA5,  // right Alt
        (0x5B, true) => 0x5B,  // left Windows
        (0x5C, true) => 0x5C,  // right Windows
        _ => return None,
    })
}

fn keyboard_input(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn send(inputs: &[INPUT]) {
    if inputs.is_empty() {
        return;
    }
    // SAFETY: a slice of fully initialized INPUTs.
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if (sent as usize) < inputs.len() {
        // Blocked: an elevated window has focus, or the secure desktop is up.
        tracing::debug!("input: SendInput sent {sent} of {}", inputs.len());
    }
}

/// Wakes the displays: a pointer nudge there and back counts as input.
pub fn nudge() {
    send(&[mouse(1, 0, 0, MOUSEEVENTF_MOVE), mouse(-1, 0, 0, MOUSEEVENTF_MOVE)]);
}

impl Drop for Injector {
    fn drop(&mut self) {
        self.cancel_touch();
    }
}

impl crate::media::InputSink for Injector {
    fn handle(&mut self, ev: Ev) {
        Injector::handle(self, ev)
    }
    fn paste(&mut self) {
        Injector::paste(self)
    }
    fn release_all(&mut self) {
        Injector::release_all(self)
    }
    fn set_displays(&mut self, displays: &[u32]) {
        Injector::set_displays(self, displays)
    }
    fn set_window_rect(&mut self, rect: Option<[f64; 4]>) {
        self.cancel_touch();
        self.window = rect.map(|[x, y, w, h]| Rect { x, y, w, h });
    }
    fn displays_moved(&mut self) {
        self.cancel_touch();
    }
    fn move_on_display(&mut self, display: u32, x: f32, y: f32) {
        self.cancel_touch();
        let Some(r) = video::rect_of(display) else { return };
        self.move_in(r, x, y);
    }
    /// Resolved text uses Unicode packets, never a key inferred from the host/helper layout.
    /// Keep the existing pacing: Notepad has repeated the last character on bursts.
    fn type_text(&mut self, text: &str) -> bool {
        self.cancel_touch();
        // Modifiers already forwarded by the viewer must not turn resolved text into a
        // shortcut. Only lift Glass-owned Ctrl/Alt/Win, leaving Shift held for IMEs.
        let modifiers: Vec<_> = self.held.iter().copied().filter(|&k| keymap::is_text_modifier(k)).collect();
        if modifiers.iter().any(|&k| k == LEFT_WIN || k == RIGHT_WIN) {
            send(&[keyboard(MASK, true), keyboard(MASK, false)]);
            self.mask_win = true;
        }
        if !modifiers.is_empty() {
            send(&modifiers.iter().map(|&k| keyboard(k, false)).collect::<Vec<_>>());
            settle();
        }
        for ch in text.chars() {
            if ch == '\n' {
                // Enter is an explicit action; don't release a physical Enter being held.
                let enter = Key::Scan(0x1C, false);
                if self.held.contains(&enter) { send(&[keyboard(enter, true)]); }
                else { tap(enter); }
            } else {
                send(&unicode_inputs(ch));
                std::thread::sleep(UNICODE_GAP);
            }
        }
        if !modifiers.is_empty() {
            // Keep the last text/Enter event clear of the restored shortcut modifiers.
            settle();
            send(&modifiers.iter().map(|&k| keyboard(k, true)).collect::<Vec<_>>());
            settle();
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolved_text_packets_are_layout_free_and_keep_surrogate_pairs_together() {
        let fields = |ch| unicode_inputs(ch).into_iter().map(|i| unsafe {
            let k = i.Anonymous.ki;
            (k.wVk.0, k.wScan, k.dwFlags)
        }).collect::<Vec<_>>();
        for (ch, unit) in [('z', 0x007A), ('@', 0x0040), ('č', 0x010D), (' ', 0x0020)] {
            assert_eq!(fields(ch), vec![
                (0, unit, KEYEVENTF_UNICODE),
                (0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
            ]);
        }
        assert_eq!(fields('😀'), vec![
            (0, 0xD83D, KEYEVENTF_UNICODE), (0, 0xDE00, KEYEVENTF_UNICODE),
            (0, 0xD83D, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
            (0, 0xDE00, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
        ]);
    }

    #[test]
    fn modifiers_go_as_virtual_keys_and_other_keys_as_scan_codes() {
        let flags = |i: INPUT| unsafe { (i.Anonymous.ki.wVk.0, i.Anonymous.ki.wScan, i.Anonymous.ki.dwFlags) };
        assert_eq!(flags(keyboard(Key::Scan(0x2A, false), true)), (0xA0, 0x2A, KEYBD_EVENT_FLAGS(0)));
        assert_eq!(flags(keyboard(Key::Scan(0x1D, true), false)), (0xA3, 0x1D, KEYEVENTF_KEYUP | KEYEVENTF_EXTENDEDKEY));
        assert_eq!(flags(keyboard(LEFT_WIN, true)).0, 0x5B);
        assert_eq!(flags(keyboard(V, true)), (0, 0x2F, KEYEVENTF_SCANCODE));
        // Keypad Enter shares Enter's scan code but isn't a modifier.
        assert_eq!(modifier_vk(0x1C, true), None);
    }

    #[test]
    fn a_wheel_notch_scrolls_as_far_at_any_scaling() {
        // 40 desktop px at 100%, 60 at 150%: one notch either way.
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let physical = 40.0 * scale;
            assert_eq!((physical / scale) * WHEEL_UNITS_PER_POINT, 120.0);
        }
    }

    #[test]
    fn portrait_negative_coordinates_send_mouse_and_pen_to_the_same_pixel() {
        let monitor = Rect { x: -1440.0, y: -900.0, w: 1440.0, h: 2560.0 };
        let screen = Rect { x: -1440.0, y: -900.0, w: 5280.0, h: 3060.0 };
        let decode = |unit: i32, origin: f64, size: f64| origin as i32 + unit * size as i32 / 65536;
        for i in 0..=4096 {
            let t = i as f32 / 4096.0;
            let p = pixel(monitor, t, 1.0 - t);
            let (x, y) = absolute(p.0 as f64, p.1 as f64, screen);
            assert_eq!((decode(x, screen.x, screen.w), decode(y, screen.y, screen.h)), p);
            assert!(inside(monitor, p));
        }
        assert_eq!(pixel(monitor, 1.0, 1.0), (-1, 1659));
        assert!(!inside(monitor, (0, 0)));
    }

    #[test]
    fn absolute_coordinates_span_the_virtual_screen() {
        // Two 1920-wide displays, the second left of the primary.
        let screen = Rect { x: -1920.0, y: 0.0, w: 3840.0, h: 1080.0 };
        assert_eq!(absolute(-1920.0, 0.0, screen), (8, 30));
        assert_eq!(absolute(0.0, 539.5, screen).0, 32776);
        assert_eq!(absolute(1919.0, 1079.0, screen), (65527, 65505));
        assert_eq!(absolute(5000.0, -10.0, screen), (65535, 0));
    }
}
