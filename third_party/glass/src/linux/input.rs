//! Wayland requests keyboard and pointer access with the share. Use uinput
//! only on compositors without a RemoteDesktop portal, and XTEST on X11.
use std::sync::Arc;
use super::portal::{self, Controller, InputAccess};

use std::collections::HashSet;
use std::fs::OpenOptions;

use evdev::uinput::VirtualDevice;
use evdev::{
    AbsInfo, AbsoluteAxisCode, AttributeSet, EventType, InputEvent, KeyCode, RelativeAxisCode,
    UinputAbsSetup,
};
use glass_proto::InputEvent as Ev;

use super::keymap::{
    self, BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, KEY_LEFTCTRL, KEY_LEFTMETA, KEY_RIGHTCTRL, KEY_RIGHTMETA, KEY_V,
};
use super::video::{self, Rect};
use super::x11_input::{self, X11Input};

/// Absolute pointer resolution across the whole desktop layout.
const ABS_MAX: i32 = 65535;
/// Viewers scroll in desktop (logical) pixels; one wheel notch is 120 hi-res units,
/// roughly 40 px.
const HI_RES_PER_PIXEL: f32 = 3.0;

/// One notch is 10 Wayland axis units. Keep the same distance as the
/// 120-unit evdev wheel, without rounding touchpad deltas to whole notches.
fn portal_axis(pixels: f32) -> f64 {
    f64::from(pixels) * f64::from(HI_RES_PER_PIXEL) * 10.0 / 120.0
}

pub fn has_accessibility() -> bool {
    if super::is_x11() {
        return x11_input::available();
    }
    match portal::input_access() {
        InputAccess::Portal => super::permissions::input_active(),
        InputAccess::Uinput => OpenOptions::new().write(true).open("/dev/uinput").is_ok(),
        InputAccess::Unavailable => false,
    }
}

pub struct Injector {
    /// Set on X11, where XTEST replaces the two virtual devices.
    x11: Option<X11Input>,
    portal: Option<Arc<Controller>>,
    keyboard: Option<VirtualDevice>,
    pointer: Option<VirtualDevice>,
    /// The streamed displays, by stream number.
    displays: Vec<u32>,
    /// Logical rect of each streamed display, by stream number.
    bounds: Vec<Rect>,
    /// Bounding box of every monitor; the absolute pointer spans this.
    layout: Rect,
    held: HashSet<u16>,
    buttons: [bool; 3],
    wheel: (f32, f32),
    /// Hi-res wheel movement under a unit, not sent yet (trackpads send fractions).
    hi_res: (f32, f32),
    /// Where the pointer is, in logical desktop coordinates (for relative moves).
    pos: (f64, f64),
}

impl Injector {
    /// A Wayland portal does not disclose the current keyboard layout.
    pub fn shortcut_keys(&self) -> [Option<u16>; 26] {
        self.x11.as_ref().and_then(X11Input::shortcut_keys).unwrap_or([None; 26])
    }

    pub fn new(display: u32) -> Self {
        let mut this = Self {
            x11: None,
            portal: None,
            keyboard: None,
            pointer: None,
            displays: Vec::new(),
            bounds: Vec::new(),
            layout: Rect::default(),
            held: HashSet::new(),
            buttons: [false; 3],
            wheel: (0.0, 0.0),
            hi_res: (0.0, 0.0),
            pos: (0.0, 0.0),
        };
        this.set_displays(&[display]);
        this.ensure_devices();
        this
    }

    /// Creates the virtual devices if they don't exist yet (e.g. access was granted
    /// after the host started).
    fn ensure_devices(&mut self) {
        if self.x11.is_some() || self.portal.is_some() || (self.keyboard.is_some() && self.pointer.is_some()) {
            return;
        }
        if super::is_x11() {
            self.x11 = X11Input::open();
            match self.x11 {
                Some(_) => tracing::info!("input: XTEST ready"),
                None => tracing::warn!("input: the X server has no XTEST extension; remote input is off"),
            }
            return;
        }
        match portal::input_access() {
            InputAccess::Portal => {
                self.portal = Controller::current();
                if self.portal.is_none() {
                    super::permissions::input_ended();
                }
                return;
            }
            InputAccess::Unavailable => return,
            InputAccess::Uinput => {}
        }
        match build_devices() {
            Ok((keyboard, pointer)) => {
                self.keyboard = Some(keyboard);
                self.pointer = Some(pointer);
                tracing::info!("input: virtual keyboard and pointer ready");
            }
            Err(e) => tracing::warn!("input: can't create uinput devices ({e})"),
        }
    }

    pub fn set_displays(&mut self, displays: &[u32]) {
        self.release_all();
        // After the viewer confirms a frame, let a headless compositor
        // advertise its first pointer to clients before the first tap.
        // At construction the controller is still absent.
        if let Some(portal) = &self.portal {
            portal.relative(0.0, 0.0);
        }
        self.displays = displays.to_vec();
        self.read_rects();
    }

    /// Reads the streamed displays' rects (logical coordinates).
    fn read_rects(&mut self) {
        self.bounds = self
            .displays
            .iter()
            .filter_map(|&id| video::rect_of(id))
            .collect();
        self.layout = video::layout_rect();
    }

    /// Moves the absolute pointer to `x`, `y` (0..1) of the rectangle `r` (logical coords).
    fn move_in(&mut self, display: u32, r: video::Rect, x: f32, y: f32) {
        let local = |n: f32, size: f64| (f64::from(n.clamp(0.0, 1.0)) * size).min((size - 1.0).max(0.0));
        if let Some(portal) = &self.portal {
            // Portal absolute motion is relative to a shared stream, in
            // logical coordinates. Desktop offsets are already accounted for.
            return portal.absolute(display, local(x, r.w), local(y, r.h));
        }
        if self.x11.is_some() {
            // XTEST rounds to root-window pixels. Clamp before applying the
            // display offset so the last point cannot enter its neighbour.
            return self.move_to(r.x + local(x, r.w), r.y + local(y, r.h));
        }
        let gx = r.x + x.clamp(0.0, 1.0) as f64 * r.w;
        let gy = r.y + y.clamp(0.0, 1.0) as f64 * r.h;
        self.move_to(gx, gy);
    }

    fn move_to(&mut self, gx: f64, gy: f64) {
        self.pos = (gx, gy);
        if let Some(x11) = &self.x11 {
            // Root-window pixels are the logical coordinates on X11.
            return x11.motion(gx, gy);
        }
        let l = self.layout;
        let ax = (((gx - l.x) / l.w.max(1.0)) * ABS_MAX as f64).round() as i32;
        let ay = (((gy - l.y) / l.h.max(1.0)) * ABS_MAX as f64).round() as i32;
        self.pointer(&[
            InputEvent::new(
                EventType::ABSOLUTE.0,
                AbsoluteAxisCode::ABS_X.0,
                ax.clamp(0, ABS_MAX),
            ),
            InputEvent::new(
                EventType::ABSOLUTE.0,
                AbsoluteAxisCode::ABS_Y.0,
                ay.clamp(0, ABS_MAX),
            ),
        ]);
    }

    pub fn handle(&mut self, ev: Ev) {
        self.ensure_devices();
        if matches!(ev, Ev::MouseDown { .. } | Ev::Scroll { .. })
            && let Some(x11) = &self.x11
        {
            let Some((x, y)) = x11.pointer_position() else { return };
            if !self.bounds.iter().any(|r| (r.x..r.x + r.w).contains(&x) && (r.y..r.y + r.h).contains(&y)) {
                return;
            }
        }
        match ev {
            Ev::MouseMove { x, y, stream } => {
                let Some(r) = self
                    .bounds
                    .get(stream as usize)
                    .or(self.bounds.first())
                    .copied()
                else {
                    return;
                };
                if let Some(&display) = self.displays.get(stream as usize).or(self.displays.first()) {
                    self.move_in(display, r, x, y);
                }
            }
            Ev::MouseMoveBy { dx, dy } => {
                if let Some(portal) = &self.portal {
                    return portal.relative(dx, dy);
                }
                let l = if self.x11.is_some() && self.displays.len() == 1 {
                    let Some(&bounds) = self.bounds.first() else { return };
                    bounds
                } else {
                    self.layout
                };
                let x = (self.pos.0 + dx as f64).clamp(l.x, l.x + l.w - 1.0);
                let y = (self.pos.1 + dy as f64).clamp(l.y, l.y + l.h - 1.0);
                self.move_to(x, y);
            }
            // Routed to crate::gamepad by the server, never here; text goes to type_text.
            Ev::Gamepad { .. } | Ev::Text { .. } => {}
            // Pressure needs a tablet device; the pen still works as a mouse.
            Ev::Pen { .. } => {}
            Ev::MouseDown { button } | Ev::MouseUp { button } => {
                let down = matches!(ev, Ev::MouseDown { .. });
                let code = match button {
                    0 => BTN_LEFT,
                    1 => BTN_MIDDLE,
                    2 => BTN_RIGHT,
                    _ => return,
                };
                if self.x11.is_some() && !down && !self.buttons[button as usize] {
                    return;
                }
                self.buttons[button as usize] = down;
                if let Some(portal) = &self.portal {
                    return portal.button(code, down);
                }
                if let Some(x11) = &self.x11 {
                    return x11.button([1, 2, 3][button as usize], down);
                }
                self.pointer(&[InputEvent::new(EventType::KEY.0, code, down as i32)]);
            }
            Ev::Scroll { dx, dy } => {
                // DOM: +dy scrolls down. evdev: +wheel scrolls up, +hwheel scrolls right.
                if !dx.is_finite() || !dy.is_finite() {
                    return;
                }
                if let Some(portal) = &self.portal {
                    return portal.scroll(portal_axis(dx), portal_axis(dy));
                }
                self.hi_res.0 -= dy * HI_RES_PER_PIXEL;
                self.hi_res.1 += dx * HI_RES_PER_PIXEL;
                let (v, h) = (self.hi_res.0.trunc(), self.hi_res.1.trunc());
                self.hi_res.0 -= v;
                self.hi_res.1 -= h;
                self.wheel.0 += v;
                self.wheel.1 += h;
                // Whole notches, for X11 and for apps that ignore hi-res scrolling.
                let notches = (
                    (self.wheel.0 / 120.0).trunc(),
                    (self.wheel.1 / 120.0).trunc(),
                );
                self.wheel.0 -= notches.0 * 120.0;
                self.wheel.1 -= notches.1 * 120.0;
                if let Some(x11) = &self.x11 {
                    return x11.scroll(notches.0 as i32, notches.1 as i32);
                }
                let mut events = vec![
                    InputEvent::new(
                        EventType::RELATIVE.0,
                        RelativeAxisCode::REL_WHEEL_HI_RES.0,
                        v as i32,
                    ),
                    InputEvent::new(
                        EventType::RELATIVE.0,
                        RelativeAxisCode::REL_HWHEEL_HI_RES.0,
                        h as i32,
                    ),
                ];
                if notches.0 != 0.0 {
                    events.push(InputEvent::new(
                        EventType::RELATIVE.0,
                        RelativeAxisCode::REL_WHEEL.0,
                        notches.0 as i32,
                    ));
                }
                if notches.1 != 0.0 {
                    events.push(InputEvent::new(
                        EventType::RELATIVE.0,
                        RelativeAxisCode::REL_HWHEEL.0,
                        notches.1 as i32,
                    ));
                }
                self.pointer(&events);
            }
            Ev::KeyDown { keycode } | Ev::KeyUp { keycode } => {
                let down = matches!(ev, Ev::KeyDown { .. });
                let Some(code) = keymap::to_evdev(keycode) else {
                    return;
                };
                if down {
                    self.held.insert(code);
                } else {
                    self.held.remove(&code);
                }
                self.key(code, down);
            }
        }
    }

    /// Pastes with Ctrl+V. The client triggers this from ⌘V, which arrives here as Super,
    /// so Super is lifted for the paste and restored after.
    pub fn paste(&mut self) {
        let supers: Vec<u16> = [KEY_LEFTMETA, KEY_RIGHTMETA]
            .into_iter()
            .filter(|k| self.held.contains(k))
            .collect();
        for &k in &supers {
            self.key(k, false);
        }
        // A Ctrl the viewer is holding (Ctrl+V from a PC) stays down: letting it go here would
        // make the next key typed with it plain.
        let ctrl_held = self.held.contains(&KEY_LEFTCTRL) || self.held.contains(&KEY_RIGHTCTRL);
        if !ctrl_held {
            self.key(KEY_LEFTCTRL, true);
        }
        self.key(KEY_V, true);
        self.key(KEY_V, false);
        if !ctrl_held {
            self.key(KEY_LEFTCTRL, false);
        }
        for &k in &supers {
            self.key(k, true);
        }
    }

    /// Releases anything still held, e.g. when a client disconnects mid-drag.
    pub fn release_all(&mut self) {
        for button in 0..3u8 {
            if self.buttons[button as usize] {
                self.handle(Ev::MouseUp { button });
            }
        }
        for code in std::mem::take(&mut self.held) {
            self.key(code, false);
        }
    }

    fn key(&mut self, code: u16, down: bool) {
        if let Some(portal) = &self.portal {
            return portal.key(code, down);
        }
        if let Some(x11) = self.x11.as_mut() {
            return x11.key(code, down);
        }
        if let Some(kb) = self.keyboard.as_mut()
            && let Err(e) = kb.emit(&[InputEvent::new(EventType::KEY.0, code, down as i32)])
        {
            tracing::warn!("input: keyboard emit failed: {e}");
        }
    }

    fn pointer(&mut self, events: &[InputEvent]) {
        if let Some(p) = self.pointer.as_mut()
            && let Err(e) = p.emit(events)
        {
            tracing::warn!("input: pointer emit failed: {e}");
        }
    }
}

fn build_devices() -> std::io::Result<(VirtualDevice, VirtualDevice)> {
    let keys: AttributeSet<KeyCode> = keymap::all_evdev().map(KeyCode::new).collect();
    let keyboard = VirtualDevice::builder()?
        .name("Glass keyboard")
        .with_keys(&keys)?
        .build()?;

    let buttons: AttributeSet<KeyCode> = [BTN_LEFT, BTN_RIGHT, BTN_MIDDLE]
        .into_iter()
        .map(KeyCode::new)
        .collect();
    let axis = |code| UinputAbsSetup::new(code, AbsInfo::new(0, 0, ABS_MAX, 0, 0, 0));
    let wheels = AttributeSet::from_iter([
        RelativeAxisCode::REL_WHEEL,
        RelativeAxisCode::REL_HWHEEL,
        RelativeAxisCode::REL_WHEEL_HI_RES,
        RelativeAxisCode::REL_HWHEEL_HI_RES,
    ]);
    // ABS_X/ABS_Y plus buttons and no BTN_TOUCH: libinput treats it as an absolute
    // pointer (like a VM's tablet device) spanning the whole layout.
    let pointer = VirtualDevice::builder()?
        .name("Glass pointer")
        .with_keys(&buttons)?
        .with_absolute_axis(&axis(AbsoluteAxisCode::ABS_X))?
        .with_absolute_axis(&axis(AbsoluteAxisCode::ABS_Y))?
        .with_relative_axes(&wheels)?
        .build()?;
    Ok((keyboard, pointer))
}

impl crate::media::InputSink for Injector {
    fn handle(&mut self, ev: glass_proto::InputEvent) {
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
    fn displays_moved(&mut self) {
        // Nothing to release: a drag goes on across the resize.
        self.read_rects();
    }
    /// X11 types any characters (spare keycodes); uinput only the layout's keys.
    fn type_text(&mut self, text: &str) -> bool {
        self.ensure_devices();
        self.x11.as_mut().is_some_and(|x11| x11.type_text(text, &self.held))
    }
    fn move_on_display(&mut self, display: u32, x: f32, y: f32) {
        self.ensure_devices();
        self.layout = video::layout_rect();
        if let Some(r) = video::rect_of(display) {
            self.move_in(display, r, x, y);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portal_scrolling_preserves_wheel_distance_and_small_deltas() {
        assert_eq!(portal_axis(40.0), 10.0);
        assert_eq!(portal_axis(-80.0), -20.0);
        assert_eq!(portal_axis(0.5), 0.125);
        assert_eq!(portal_axis(-1.5), -0.375);
        assert_eq!(portal_axis(0.5) * 80.0, portal_axis(40.0));
    }

    fn rect(w: f64, h: f64) -> Rect {
        Rect { x: 0.0, y: 0.0, w, h }
    }

    #[test]
    fn pointer_follows_a_resized_screen() {
        // No devices: only the mapping is under test.
        let mut input = Injector {
            x11: None,
            portal: None,
            keyboard: None,
            pointer: None,
            displays: Vec::new(),
            bounds: Vec::new(),
            layout: Rect::default(),
            held: HashSet::new(),
            buttons: [false; 3],
            wheel: (0.0, 0.0),
            hi_res: (0.0, 0.0),
            pos: (0.0, 0.0),
        };
        video::set_rects_for_test(vec![rect(1872.0, 935.0)]);
        input.set_displays(&[0]);
        assert_eq!(input.bounds[0].w, 1872.0);

        // xrdp resizes the screen while it streams: the capturer updates the rect and
        // tells input (`on_resize` → `displays_moved`).
        video::set_rects_for_test(vec![rect(2560.0, 1600.0)]);
        crate::media::InputSink::displays_moved(&mut input);
        assert_eq!((input.bounds[0].w, input.bounds[0].h), (2560.0, 1600.0));
        assert_eq!((input.layout.w, input.layout.h), (2560.0, 1600.0), "relative moves span it too");
    }
}
