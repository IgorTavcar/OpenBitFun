//! Read the current Command-layer layout on the helper's main thread. Carbon
//! text input source calls may assert if invoked from an input worker.
use std::ffi::{c_ulong, c_void};
use std::ptr::NonNull;
use std::sync::Mutex;

use objc2_core_foundation::{CFData, CFRetained, CFType};

type Keys = [Option<u16>; 26];
static KEYS: Mutex<Keys> = Mutex::new([None; 26]);

pub(super) fn current() -> Keys {
    *KEYS.lock().unwrap_or_else(|e| e.into_inner())
}

unsafe extern "C" {
    fn pthread_main_np() -> i32;
}

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn TISCopyCurrentKeyboardLayoutInputSource() -> *mut CFType;
    fn TISGetInputSourceProperty(source: &CFType, property: *const c_void) -> *const CFData;
    static kTISPropertyUnicodeKeyLayoutData: *const c_void;
    fn LMGetKbdType() -> u8;
    fn UCKeyTranslate(
        layout: *const c_void,
        key: u16,
        action: u16,
        modifiers: u32,
        kind: u32,
        options: u32,
        dead: *mut u32,
        capacity: c_ulong,
        written: *mut c_ulong,
        chars: *mut u16,
    ) -> i32;
}

fn letters(mut translate: impl FnMut(u16) -> Option<u16>) -> Keys {
    let mut keys = [None; 26];
    for code in 0..=0x32 {
        if matches!(code, 0x24 | 0x30 | 0x31) {
            continue;
        }
        if let Some(letter) = translate(code)
            && let Ok(c) = u8::try_from(letter)
            && c.is_ascii_alphabetic()
        {
            keys[usize::from(c.to_ascii_lowercase() - b'a')] = Some(code);
        }
    }
    keys
}

/// SAFETY: TIS must be called on the helper's main thread.
unsafe fn read_layout() -> Option<Keys> {
    // SAFETY: TIS follows the Core Foundation copy rule. The selected
    // property is CFData borrowed for the lifetime of the source.
    let source = unsafe { CFRetained::from_raw(NonNull::new(TISCopyCurrentKeyboardLayoutInputSource())?) };
    let data = unsafe { TISGetInputSourceProperty(&source, kTISPropertyUnicodeKeyLayoutData).as_ref()? };
    let layout = data.byte_ptr();
    if data.is_empty() || layout.is_null() {
        return None;
    }
    // SAFETY: main-thread query for the current hardware keyboard type.
    let kind = u32::from(unsafe { LMGetKbdType() });
    Some(letters(|code| {
        // kUCKeyActionDown, cmdKey >> 8 and kUCKeyTranslateNoDeadKeysMask.
        // Dvorak-QWERTY, for example, changes layout under Command.
        let (mut dead, mut len, mut letter) = (0, 0, 0);
        // SAFETY: layout remains borrowed from source throughout this call.
        // The buffer is bounded to one UTF-16 unit, enough for ASCII.
        let status = unsafe { UCKeyTranslate(layout.cast(), code, 0, 1, kind, 1, &mut dead, 1, &mut len, &mut letter) };
        (status == 0 && len == 1).then_some(letter)
    }))
}

/// Called periodically and before a negotiated shortcut on the helper's
/// main thread. Input workers consume a plain snapshot.
pub fn refresh_shortcut_keys() {
    // SAFETY: read-only thread identity query, valid on any thread.
    if unsafe { pthread_main_np() } == 0 {
        return;
    }
    // SAFETY: checked above on this thread. Read before taking the cache lock.
    let keys = unsafe { read_layout() }.unwrap_or([None; 26]);
    *KEYS.lock().unwrap_or_else(|e| e.into_inner()) = keys;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_layer_letters_skip_nonprinting_and_non_latin_results() {
        let map = letters(|key| match key {
            0x00 => Some(b'Q' as u16),
            0x0c => Some(b'a' as u16),
            0x2f => Some(b'v' as u16),
            0x24 | 0x30 | 0x31 => panic!("nonprinting key queried"),
            0x0e => Some('商' as u16),
            _ => None,
        });
        assert_eq!([map[0], map[16], map[21]], [Some(0x0c), Some(0x00), Some(0x2f)]);
        assert_eq!(map.iter().flatten().count(), 3);
    }

    #[test]
    fn worker_cannot_refresh_the_cached_input_source() {
        let before = current();
        std::thread::spawn(refresh_shortcut_keys).join().unwrap();
        assert_eq!(before, current());
    }
}
