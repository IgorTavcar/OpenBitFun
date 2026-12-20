//! Input on X11 through the XTEST extension. Unlike uinput it needs no device access, and
//! it reaches X servers that have no kernel input devices at all (xrdp, Xvnc, Xvfb).
//!
//! Text is typed as any characters, not only the keyboard layout's: a character the
//! keymap has is its key (with Shift for its second level); any other (ə, ş, Cyrillic,
//! emoji) is put on a spare keycode for the moment (`ChangeKeyboardMapping`), then
//! pressed, as `xdotool type` does.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::xkb::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{self, ConnectionExt as _};
use x11rb::protocol::xtest::{self, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;

/// X keycodes are evdev codes plus this for the main block of the keyboard, under both
/// keycode sets in use (evdev, and the older xfree86 one that xrdp still has).
const EVDEV_OFFSET: u16 = 8;

/// From this evdev code up the two keycode sets disagree (arrows, Home, Delete, right-hand
/// modifiers, media keys), so those keys are found in the server's keymap by keysym.
const FIRST_EXTENDED: u16 = 96;

/// evdev code → the keysym(s) such a key carries, for every extended key in `keymap`.
const EXTENDED: &[(u16, &[u32])] = &[
    (96, &[0xff8d]),          // KP_Enter
    (97, &[0xffe4]),          // Control_R
    (98, &[0xffaf]),          // KP_Divide
    (99, &[0xff61, 0xff15]),  // Print / Sys_Req
    (100, &[0xffea, 0xfe03]), // Alt_R, or ISO_Level3_Shift where it is AltGr
    (102, &[0xff50]),         // Home
    (103, &[0xff52]),         // Up
    (104, &[0xff55]),         // Prior
    (105, &[0xff51]),         // Left
    (106, &[0xff53]),         // Right
    (107, &[0xff57]),         // End
    (108, &[0xff54]),         // Down
    (109, &[0xff56]),         // Next
    (110, &[0xff63]),         // Insert
    (111, &[0xffff]),         // Delete
    (113, &[0x1008_ff12]),    // XF86AudioMute
    (114, &[0x1008_ff11]),    // XF86AudioLowerVolume
    (115, &[0x1008_ff13]),    // XF86AudioRaiseVolume
    (117, &[0xffbd]),         // KP_Equal
    (125, &[0xffeb]),         // Super_L
    (126, &[0xffec]),         // Super_R
    (183, &[0xffca]),         // F13
    (184, &[0xffcb]),         // F14
    (185, &[0xffcc]),         // F15
    (186, &[0xffcd]),         // F16
    (187, &[0xffce]),         // F17
    (188, &[0xffcf]),         // F18
    (189, &[0xffd0]),         // F19
    (190, &[0xffd1]),         // F20
];

/// Spare keycodes (no keysyms in the keymap) used in turn for characters the keymap lacks.
/// Several, so a key just pressed keeps its character while an app reads the press.
const MAX_SPARES: usize = 12;
// XTEST delivery is asynchronous. A busy toolkit may resolve the keycode
// several frames after X accepted it, even after a disconnect.
const SPARE_GRACE: Duration = Duration::from_millis(80);

struct Spare {
    code: u8,
    sym: u32,
    pressed: Option<Instant>,
}

fn wait_for_read(pressed: Option<Instant>) {
    if let Some(at) = pressed
        && let Some(left) = SPARE_GRACE.checked_sub(at.elapsed())
    {
        std::thread::sleep(left);
    }
}

const SHIFT_L: u32 = 0xffe1;
/// Between typed characters: apps drop bursts of synthetic keys.
const CHAR_PAUSE: Duration = Duration::from_millis(2);

/// The X keysym that types `c`: Latin-1 is its code, the rest Unicode keysyms.
fn keysym_of(c: char) -> u32 {
    match c {
        '\n' | '\r' => 0xff0d, // Return
        '\t' => 0xff09,        // Tab
        '\u{8}' => 0xff08,     // BackSpace
        c if (' '..='~').contains(&c) || ('\u{a0}'..='\u{ff}').contains(&c) => c as u32,
        c => 0x0100_0000 | c as u32,
    }
}

/// X11 alphabetic keys need a pair of case levels for Shift+Caps Lock
/// to produce lowercase. Leave multi-character folds (e.g. ß) alone.
fn uppercase(sym: u32) -> Option<u32> {
    let letter = char::from_u32(sym & 0xff_ffff)?;
    if !matches!(sym, 0..=0xff | 0x0100_0000..=0x0110_ffff) || !letter.is_lowercase() {
        return None;
    }
    let mut upper = letter.to_uppercase();
    let first = upper.next()?;
    (first != letter && upper.next().is_none()).then(|| keysym_of(first))
}

/// XKB may mirror the requested levels in the core map's second group.
/// Never restore a spare that a layout switch has repurposed.
fn owns_spare(sym: u32, levels: &[u32]) -> bool {
    let pair = [sym, uppercase(sym).unwrap_or(sym)];
    levels.starts_with(&pair) && levels[2..].chunks(2).all(|v| v == pair || v.iter().all(|&s| s == 0))
}

/// The keymap is read again after this long: xrdp replaces it when a client connects.
const KEYMAP_AGE: Duration = Duration::from_secs(5);

/// One XKB group shared by all layouts, or the selected group's levels.
/// Missing levels are not evidence that the first group is active.
fn levels(row: &xkb::KeySymMap, group: usize) -> &[u32] {
    let width = usize::from(row.width);
    if row.syms.len() == width {
        return &row.syms;
    }
    row.syms.get(group * width..(group + 1) * width).unwrap_or_default()
}

/// Whether the X server accepts synthetic input.
pub fn available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| X11Input::open().is_some())
}

pub struct X11Input {
    conn: RustConnection,
    root: xproto::Window,
    xkb: bool,
    /// Extended keys' X keycodes by evdev code, and when they were looked up.
    extended: Option<(Instant, HashMap<u16, u8>)>,
    /// Spare keycodes borrowed for text. Given back (no keysyms) on drop.
    spares: Vec<Spare>,
}

impl X11Input {
    pub fn open() -> Option<Self> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        conn.extension_information(xtest::X11_EXTENSION_NAME).ok()??;
        conn.xtest_get_version(2, 2).ok()?.reply().ok()?;
        let root = conn.setup().roots[screen].root;
        let xkb = conn.xkb_use_extension(1, 0).ok().and_then(|c| c.reply().ok()).is_some_and(|r| r.supported);
        Some(Self { conn, root, xkb, extended: None, spares: Vec::new() })
    }

    /// Pipeline the map and state so a periodic refresh costs one round trip.
    fn active_symbols(&self, first: u8, count: u8) -> Option<(Vec<xkb::KeySymMap>, usize, xproto::ModMask)> {
        if !self.xkb {
            return None;
        }
        let device = u16::from(xkb::ID::USE_CORE_KBD);
        let map = self
            .conn
            .send_trait_request_with_reply(xkb::GetMapRequest {
                device_spec: device,
                partial: xkb::MapPart::KEY_SYMS,
                first_key_sym: first,
                n_key_syms: count,
                ..Default::default()
            })
            .ok()?;
        let state = self.conn.xkb_get_state(device).ok()?;
        let symbols = map.reply().ok()?.map.syms_rtrn?;
        let state = state.reply().ok()?;
        Some((symbols, usize::from(u8::from(state.group)), state.mods))
    }

    /// Query only the main typing block, KEY_1 through KEY_102ND.
    pub(super) fn shortcut_keys(&self) -> Option<[Option<u16>; 26]> {
        let first = 10;
        let (symbols, group, _) = self.active_symbols(first, 95 - first)?;
        let mut keys = [None; 26];
        for code in 0..=0x32 {
            if matches!(code, 0x24 | 0x30 | 0x31) {
                continue;
            }
            let xcode = super::keymap::to_evdev(code)? + EVDEV_OFFSET;
            let row = symbols.get(usize::from(xcode) - usize::from(first))?;
            if let Some(&sym) = levels(row, group).first()
                && let Ok(c) = u8::try_from(sym)
                && c.is_ascii_alphabetic()
            {
                keys[usize::from(c.to_ascii_lowercase() - b'a')] = Some(code);
            }
        }
        Some(keys)
    }

    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) {
        let sent = self
            .conn
            .xtest_fake_input(kind, detail, x11rb::CURRENT_TIME, self.root, x, y, 0)
            .map(drop)
            .map_err(anyhow::Error::from)
            .and_then(|()| Ok(self.conn.flush()?));
        if let Err(e) = sent {
            tracing::warn!("input: XTEST failed: {e:#}");
        }
    }

    /// Where the server's keymap puts each extended key (its first keysym decides).
    fn read_extended(&self) -> Option<HashMap<u16, u8>> {
        let setup = self.conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let map = self.conn.get_keyboard_mapping(min, max - min + 1).ok()?.reply().ok()?;
        let per = map.keysyms_per_keycode.max(1) as usize;
        let firsts: Vec<u32> = map.keysyms.chunks(per).map(|k| k[0]).collect();
        Some(
            EXTENDED
                .iter()
                .filter_map(|&(evdev, keysyms)| {
                    let at = firsts.iter().position(|k| keysyms.contains(k))?;
                    Some((evdev, min + at as u8))
                })
                .collect(),
        )
    }

    fn keycode(&mut self, evdev: u16) -> Option<u8> {
        if evdev < FIRST_EXTENDED {
            return u8::try_from(evdev + EVDEV_OFFSET).ok();
        }
        if self.extended.as_ref().is_none_or(|(at, _)| at.elapsed() > KEYMAP_AGE) {
            self.extended = Some((Instant::now(), self.read_extended().unwrap_or_default()));
        }
        // A key the keymap doesn't have is dropped: guessing its code would press another.
        self.extended.as_ref()?.1.get(&evdev).copied()
    }

    /// A committed IME result must not turn into a shortcut. Temporarily
    /// lift only modifiers pressed by this session, even on a failed commit.
    pub fn type_text(&mut self, text: &str, held: &HashSet<u16>) -> bool {
        use super::keymap::{KEY_LEFTCTRL, KEY_LEFTMETA, KEY_RIGHTCTRL, KEY_RIGHTMETA};
        // Both sides of Ctrl, Shift, Alt (including AltGr), Super.
        let modifiers = [KEY_LEFTCTRL, KEY_RIGHTCTRL, 42, 54, 56, 100, KEY_LEFTMETA, KEY_RIGHTMETA];
        let pressed = modifiers.into_iter().filter(|code| held.contains(code));
        for code in pressed.clone() {
            self.key(code, false);
        }
        let applied = self.type_unmodified(text);
        for code in pressed {
            self.key(code, true);
        }
        applied
    }

    fn type_unmodified(&mut self, text: &str) -> bool {
        let setup = self.conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let count = max - min + 1;
        let Ok(map) = self.conn.get_keyboard_mapping(min, count) else { return false };
        let active = self.active_symbols(min, count);
        if self.xkb && active.is_none() {
            return false;
        }
        let Ok(map) = map.reply() else { return false };
        let mods = active.as_ref().map(|a| a.2).unwrap_or_default();
        // A local modifier is never ours to lift. Do not let it convert an
        // IME result to a host shortcut.
        use xproto::ModMask;
        if mods.intersects(ModMask::SHIFT | ModMask::CONTROL | ModMask::M1 | ModMask::M4 | ModMask::M5) {
            return false;
        }
        let per = (map.keysyms_per_keycode as usize).max(1);
        let keys: Vec<&[u32]> = map.keysyms.chunks(per).collect();
        let shift = keys.iter().position(|k| k[0] == SHIFT_L).map(|i| min + i as u8);
        let caps = mods.intersects(ModMask::LOCK);
        // The keymap may have been replaced since (xrdp does when a client connects): a spare
        // still holding its keysym is kept, one emptied is free again, one given a real key
        // is no longer ours.
        self.spares.retain_mut(|spare| match keys.get(spare.code.wrapping_sub(min) as usize) {
            Some(k) if owns_spare(spare.sym, k) => true,
            Some(k) if k.iter().all(|&s| s == 0) => {
                spare.sym = 0;
                true
            }
            _ => false,
        });
        // The keymap's own key for `sym` and whether it needs Shift (level 2).
        let find = |sym: u32| {
            keys.iter().enumerate().find_map(|(i, &k)| {
                let code = min + i as u8;
                if self.spares.iter().any(|spare| spare.code == code) {
                    return None;
                }
                let k = match &active {
                    Some((symbols, group, _)) => levels(symbols.get(i)?, *group),
                    None => k,
                };
                let shifted = k.iter().take(2).position(|&level| level == sym)? == 1;
                // Caps Lock flips the level only for a pair of letter cases.
                let pair = caps && uppercase(k[0]).is_some_and(|upper| k.get(1) == Some(&upper));
                // In AZERTY, for example, é shares a key with 2. Its lock
                // behavior cannot be inferred from those two symbols.
                if caps && !pair && char::from_u32(sym & 0xff_ffff).is_some_and(char::is_lowercase) {
                    return None;
                }
                let shifted = shifted ^ pair;
                (!shifted || shift.is_some()).then_some((code, shifted))
            })
        };
        let mut plan = Vec::new();
        for c in text.chars() {
            let sym = keysym_of(c);
            plan.push((sym, find(sym)));
        }
        // Keycodes with no keysyms at all, highest first: free to borrow.
        if self.spares.is_empty() {
            self.spares = (0..keys.len())
                .rev()
                .filter(|&i| keys[i].iter().all(|&k| k == 0))
                .take(MAX_SPARES)
                .map(|i| Spare { code: min + i as u8, sym: 0, pressed: None })
                .collect();
        }

        for (sym, key) in plan {
            let (code, shifted) = match key {
                Some(key) => key,
                None => match self.spare_for(sym) {
                    Some(code) => (code, caps && uppercase(sym).is_some()),
                    None => {
                        tracing::debug!("input: no spare keycode to type U+{:04X}", sym & 0xff_ffff);
                        return false;
                    }
                },
            };
            if shifted {
                let Some(shift) = shift else { return false };
                self.fake(xproto::KEY_PRESS_EVENT, shift, 0, 0);
            }
            self.fake(xproto::KEY_PRESS_EVENT, code, 0, 0);
            self.fake(xproto::KEY_RELEASE_EVENT, code, 0, 0);
            if shifted && let Some(shift) = shift {
                self.fake(xproto::KEY_RELEASE_EVENT, shift, 0, 0);
            }
            if key.is_none()
                && let Some(spare) = self.spares.iter_mut().find(|s| s.code == code)
            {
                spare.pressed = Some(Instant::now());
            }
            std::thread::sleep(CHAR_PAUSE);
        }
        true
    }

    /// Reuse an existing symbol, otherwise remap the least recently used spare.
    fn spare_for(&mut self, sym: u32) -> Option<u8> {
        if let Some(spare) = self.spares.iter().find(|s| s.sym == sym) {
            return Some(spare.code);
        }
        let spare = self.spares.iter_mut().min_by_key(|s| s.pressed)?;
        wait_for_read(spare.pressed);
        let code = spare.code;
        let current = self.conn.get_keyboard_mapping(code, 1).ok()?.reply().ok()?;
        if !owns_spare(spare.sym, &current.keysyms) && current.keysyms.iter().any(|&k| k != 0) {
            return None; // A concurrent layout switch took this code back.
        }
        let upper = uppercase(sym);
        let syms = [sym, upper.unwrap_or(sym)];
        let changed = if self.xkb && upper.is_some() {
            // Core ChangeKeyboardMapping cannot infer that arbitrary Unicode
            // letters form a case pair. Use the canonical ALPHABETIC type
            // (XkbAlphabeticIndex = 2) on this one otherwise empty key.
            let setup = self.conn.setup();
            let values = xkb::SetMapAux {
                syms: Some(vec![xkb::KeySymMap {
                    kt_index: [2, 0, 0, 0],
                    group_info: 1,
                    width: 2,
                    syms: syms.to_vec(),
                }]),
                ..Default::default()
            };
            self.conn.send_trait_request_without_reply(xkb::SetMapRequest {
                device_spec: u16::from(xkb::ID::USE_CORE_KBD),
                flags: Default::default(),
                min_key_code: setup.min_keycode,
                max_key_code: setup.max_keycode,
                first_key_sym: code,
                n_key_syms: 1,
                total_syms: 2,
                first_type: 0,
                n_types: 0,
                first_key_action: 0,
                n_key_actions: 0,
                total_actions: 0,
                first_key_behavior: 0,
                n_key_behaviors: 0,
                total_key_behaviors: 0,
                first_key_explicit: 0,
                n_key_explicit: 0,
                total_key_explicit: 0,
                first_mod_map_key: 0,
                n_mod_map_keys: 0,
                total_mod_map_keys: 0,
                first_v_mod_map_key: 0,
                n_v_mod_map_keys: 0,
                total_v_mod_map_keys: 0,
                virtual_mods: Default::default(),
                values: std::borrow::Cow::Owned(values),
            })
        } else {
            self.conn.change_keyboard_mapping(1, code, syms.len() as u8, &syms)
        }
        .map_err(anyhow::Error::from)
        .and_then(|c| Ok(c.check()?));
        if let Err(e) = changed {
            tracing::warn!("input: can't map a spare keycode: {e:#}");
            return None;
        }
        spare.sym = sym;
        Some(code)
    }

    /// Presses or releases a key, by evdev code.
    pub fn key(&mut self, evdev: u16, down: bool) {
        let Some(keycode) = self.keycode(evdev) else {
            return;
        };
        let kind = if down { xproto::KEY_PRESS_EVENT } else { xproto::KEY_RELEASE_EVENT };
        self.fake(kind, keycode, 0, 0);
    }

    /// Presses or releases a pointer button (1 left, 2 middle, 3 right).
    pub fn button(&self, button: u8, down: bool) {
        let kind = if down { xproto::BUTTON_PRESS_EVENT } else { xproto::BUTTON_RELEASE_EVENT };
        self.fake(kind, button, 0, 0);
    }

    /// XTEST buttons and wheel ticks act at the actual root-window pointer.
    /// A layout switch or a local device may have left it on another output.
    pub(super) fn pointer_position(&self) -> Option<(f64, f64)> {
        let p = self.conn.query_pointer(self.root).ok()?.reply().ok()?;
        p.same_screen.then_some((f64::from(p.root_x), f64::from(p.root_y)))
    }

    /// Moves the pointer to a position on the root window.
    pub fn motion(&self, x: f64, y: f64) {
        let clamp = |v: f64| v.round().clamp(0.0, i16::MAX as f64) as i16;
        self.fake(xproto::MOTION_NOTIFY_EVENT, 0, clamp(x), clamp(y));
    }

    /// Wheel notches: X has no scroll axis in the core protocol, a notch is a click of
    /// button 4 (up), 5 (down), 6 (left) or 7 (right).
    pub fn scroll(&self, up: i32, right: i32) {
        for (notches, positive, negative) in [(up, 4, 5), (right, 7, 6)] {
            let button = if notches > 0 { positive } else { negative };
            for _ in 0..notches.unsigned_abs().min(50) {
                self.button(button, true);
                self.button(button, false);
            }
        }
    }
}

impl Drop for X11Input {
    /// Restore the full XKB mapping and wait for the X server before closing the connection.
    /// A layout change while streaming may have assigned the key to somebody else.
    fn drop(&mut self) {
        wait_for_read(self.spares.iter().filter_map(|s| s.pressed).max());
        for &Spare { code, sym, .. } in &self.spares {
            if sym == 0 {
                continue;
            }
            let Some(mapping) = self.conn.get_keyboard_mapping(code, 1).ok().and_then(|c| c.reply().ok()) else {
                continue;
            };
            if owns_spare(sym, &mapping.keysyms) {
                let empty = vec![0; mapping.keysyms_per_keycode as usize];
                if let Ok(changed) = self.conn.change_keyboard_mapping(1, code, mapping.keysyms_per_keycode, &empty) {
                    let _ = changed.check();
                }
            }
        }
        // flush() hands XTEST requests to the socket, not necessarily to
        // the X server. Wait for one ordered reply before closing, even
        // when no spare keycodes needed restoring. Otherwise disconnecting
        // immediately after a drag can leave a modifier or button down.
        if let Ok(fence) = self.conn.get_input_focus() {
            let _ = fence.reply();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The first keysym the server's keymap has for `keycode`.
    fn keysym(input: &X11Input, keycode: u8) -> u32 {
        input.conn.get_keyboard_mapping(keycode, 1).unwrap().reply().unwrap().keysyms[0]
    }

    #[test]
    #[ignore = "requires an isolated Xvfb display with no other input"]
    fn disconnect_delivers_the_last_shift_and_mouse_releases() {
        let observer = X11Input::open().expect("XTEST observer");
        let held = || {
            let mask = observer.conn.query_pointer(observer.root).unwrap().reply().unwrap().mask;
            u16::from(mask) & u16::from(xproto::KeyButMask::SHIFT | xproto::KeyButMask::BUTTON1)
        };
        assert_eq!(held(), 0, "use a disposable display with no held inputs");
        for n in 0..200 {
            let mut input = X11Input::open().unwrap();
            input.key(42, true);
            input.button(1, true);
            input.conn.get_input_focus().unwrap().reply().unwrap();
            assert_ne!(held(), 0);
            input.button(1, false);
            input.key(42, false);
            drop(input);
            assert_eq!(held(), 0, "disconnect {n} left a held input");
        }
    }

    #[test]
    fn keysyms_of_characters() {
        assert_eq!(keysym_of('a'), 'a' as u32);
        assert_eq!(keysym_of('ü'), 0xfc, "Latin-1 is its own keysym");
        assert_eq!(keysym_of('ə'), 0x0100_0259);
        assert_eq!(keysym_of('ş'), 0x0100_015f);
        assert_eq!(keysym_of('😀'), 0x0101_f600);
        assert_eq!(keysym_of('\n'), 0xff0d);
    }

    #[test]
    fn active_group_and_case_are_independent_of_the_first_layout() {
        let row = xkb::KeySymMap {
            kt_index: [2, 2, 0, 0],
            group_info: 2,
            width: 2,
            syms: "yYzZ".chars().map(keysym_of).collect(),
        };
        assert_eq!(levels(&row, 0), &[keysym_of('y'), keysym_of('Y')]);
        assert_eq!(levels(&row, 1), &[keysym_of('z'), keysym_of('Z')]);
        assert!(levels(&row, 2).is_empty());
        let shared = xkb::KeySymMap { group_info: 1, syms: vec![97, 65], ..row };
        assert_eq!(levels(&shared, 1), &[97, 65]);
        for (a, b) in [('é', 'É'), ('σ', 'Σ'), ('я', 'Я')] {
            assert_eq!(uppercase(keysym_of(a)), Some(keysym_of(b)));
        }
        for c in ['ß', '🦀', '字', '\n'] {
            assert_eq!(uppercase(keysym_of(c)), None);
        }
    }

    #[test]
    fn a_new_layout_owns_even_a_partial_replacement_of_a_spare() {
        let sym = keysym_of('é');
        let upper = keysym_of('É');
        assert!(owns_spare(sym, &[sym, upper, sym, upper, 0, 0]));
        assert!(!owns_spare(sym, &[sym, keysym_of('2')]));
        assert!(!owns_spare(sym, &[sym, upper, sym, keysym_of('#')]));
        assert!(!owns_spare(sym, &[]));
    }

    #[test]
    #[ignore = "requires an isolated Xvfb with US layout, root focus and no other input"]
    fn committed_text_lifts_only_session_modifiers_and_restores_them() {
        use super::super::keymap::{KEY_LEFTCTRL, KEY_RIGHTCTRL};
        use x11rb::protocol::Event;
        let mut observer = X11Input::open().expect("XTEST observer");
        let events = xproto::ChangeWindowAttributesAux::new().event_mask(xproto::EventMask::KEY_PRESS);
        observer.conn.change_window_attributes(observer.root, &events).unwrap().check().unwrap();
        let mut input = X11Input::open().expect("XTEST injector");
        let state = |x11: &X11Input| x11.conn.query_pointer(x11.root).unwrap().reply().unwrap().mask;
        let a = input.keycode(30).unwrap();
        let held = HashSet::from([KEY_RIGHTCTRL, 42]);
        for &code in &held {
            input.key(code, true);
        }
        let pressed = state(&input);
        assert!(pressed.contains(xproto::KeyButMask::CONTROL | xproto::KeyButMask::SHIFT));
        assert!(input.type_text("a", &held));
        assert_eq!(state(&input), pressed);
        for &code in &held {
            input.key(code, false);
        }
        assert_eq!(u16::from(state(&input)), 0);
        observer.key(KEY_LEFTCTRL, true);
        assert!(state(&observer).contains(xproto::KeyButMask::CONTROL));
        assert!(!input.type_text("a", &HashSet::new()));
        assert!(state(&observer).contains(xproto::KeyButMask::CONTROL));
        observer.key(KEY_LEFTCTRL, false);
        assert_eq!(u16::from(state(&observer)), 0);
        let mut typed = Vec::new();
        while let Some(event) = observer.conn.poll_for_event().unwrap() {
            if let Event::KeyPress(e) = event
                && e.detail == a
            {
                typed.push(u16::from(e.state));
            }
        }
        assert_eq!(typed, [0]);
    }

    #[test]
    #[ignore = "needs an X server; changes a spare keycode and gives it back"]
    fn spare_keycodes_carry_any_character() {
        let mut input = X11Input::open().expect("an X server with XTEST");
        input.type_text("", &HashSet::new()); // finds the spares
        assert!(!input.spares.is_empty(), "the keymap has no free keycode");
        let code = input.spare_for(keysym_of('ə')).unwrap();
        assert_eq!(keysym(&input, code), 0x0100_0259);
        assert_eq!(input.spare_for(keysym_of('ə')), Some(code), "reused");
        drop(input);
        let input = X11Input::open().unwrap();
        assert_eq!(keysym(&input, code), 0, "given back");
    }

    #[test]
    #[ignore = "needs an X server; moves the pointer and puts it back"]
    fn reaches_the_x_server() {
        let mut input = X11Input::open().expect("an X server with XTEST");
        // Main-block keys sit at evdev + 8 under either keycode set.
        let a = input.keycode(30).unwrap();
        assert_eq!(keysym(&input, a), 'a' as u32);
        // Extended keys are wherever the keymap has their keysym.
        for (evdev, want) in [(103, 0xff52), (111, 0xffff), (125, 0xffeb)] {
            let keycode = input.keycode(evdev).unwrap_or_else(|| panic!("no key for evdev {evdev}"));
            assert_eq!(keysym(&input, keycode), want, "evdev {evdev}");
        }

        let at = |input: &X11Input| {
            let p = input.conn.query_pointer(input.root).unwrap().reply().unwrap();
            (p.root_x, p.root_y)
        };
        let before = at(&input);
        input.motion(123.0, 45.0);
        assert_eq!(at(&input), (123, 45));
        input.motion(before.0 as f64, before.1 as f64);
        assert_eq!(at(&input), before);
    }
}
