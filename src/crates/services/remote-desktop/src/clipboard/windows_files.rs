//! arboard 3.6 adds CF_HDROP without emptying the previous formats. A text
//! editor can then paste a stale string instead of the newly copied files.
//! Replace the formats atomically under one Win32 clipboard lock.

use std::mem::{forget, size_of, size_of_val};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows::core::{w, Owned, PCWSTR};
use windows::Win32::Foundation::{HANDLE, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::UI::Shell::{PathCchStripPrefix, DROPFILES};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_STYLE, WS_EX_NOACTIVATE,
};

const CF_HDROP: u32 = 15;
const FAILED: &str = "clipboard_write_files_failed";

pub(super) fn advertised() -> bool {
    // SAFETY: checking a predefined format requires no clipboard handle.
    unsafe { IsClipboardFormatAvailable(CF_HDROP).is_ok() }
}

struct Owner(HWND);

impl Drop for Owner {
    fn drop(&mut self) {
        // SAFETY: this worker created and exclusively owns this window.
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

struct Open;

impl Drop for Open {
    fn drop(&mut self) {
        // SAFETY: Open is acquired only after this worker opened the clipboard.
        let _ = unsafe { CloseClipboard() };
    }
}

fn path_list(paths: &[&Path]) -> Result<Vec<u16>, String> {
    let mut list = Vec::new();
    for path in paths {
        if !path.is_absolute() {
            return Err(FAILED.into());
        }
        let start = list.len();
        list.extend(path.as_os_str().encode_wide());
        if list[start..].contains(&0) || list.len() > 16 * 1024 * 1024 {
            return Err(FAILED.into());
        }
        list.push(0);
        // Explorer expects DOS/UNC paths, including for canonicalized files.
        let name = &mut list[start..];
        // SAFETY: this mutable slice includes the terminating NUL.
        unsafe { PathCchStripPrefix(name) }
            .ok()
            .map_err(|_| FAILED)?;
        let length = name.iter().position(|c| *c == 0).ok_or(FAILED)?;
        list.truncate(start + length + 1);
    }
    if list.is_empty() {
        return Err(FAILED.into());
    }
    list.push(0);
    Ok(list)
}

pub(super) fn replace(paths: &[&Path], allowed: &dyn Fn() -> bool) -> Result<(), String> {
    // Prepare every path and the complete block before replacing any data.
    let names = path_list(paths)?;
    let header = DROPFILES {
        pFiles: size_of::<DROPFILES>() as u32,
        fWide: true.into(),
        ..Default::default()
    };
    let bytes = size_of_val(&header) + size_of_val(names.as_slice());
    // SAFETY: we own this movable allocation until SetClipboardData succeeds.
    // It holds exactly one DROPFILES followed by the double-NUL UTF-16 list.
    let memory = unsafe {
        let memory = Owned::new(GlobalAlloc(GMEM_MOVEABLE, bytes).map_err(|_| FAILED)?);
        let block = GlobalLock(*memory).cast::<u8>();
        if block.is_null() {
            return Err(FAILED.into());
        }
        block.cast::<DROPFILES>().write_unaligned(header);
        std::ptr::copy_nonoverlapping(
            names.as_ptr().cast::<u8>(),
            block.add(size_of_val(&header)),
            size_of_val(names.as_slice()),
        );
        // GlobalUnlock also returns zero on the successful final unlock.
        let _ = GlobalUnlock(*memory);
        memory
    };
    // EmptyClipboard requires a real, non-NULL owner for SetClipboardData.
    // This window is never visible and remains on the clipboard worker.
    let owner = Owner(
        // SAFETY: STATIC is a system class, and HWND_MESSAGE is the Win32
        // sentinel for a message-only window. No borrowed state is passed.
        unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("STATIC"),
                PCWSTR::null(),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                None,
                None,
            )
        }
        .map_err(|_| FAILED)?,
    );
    let _locked = super::retry_write(allowed, "clipboard_occupied", || {
        // SAFETY: owner remains live until after the Open guard is dropped.
        unsafe { OpenClipboard(Some(owner.0)) }
            .map(|_| Open)
            .map_err(|_| arboard::Error::ClipboardOccupied)
    })?;
    if !allowed() {
        return Err("clipboard_disabled".into());
    }
    // SAFETY: the clipboard is open on this thread. The unlocked movable
    // block belongs to Windows once SetClipboardData accepts it.
    unsafe {
        EmptyClipboard().map_err(|_| FAILED)?;
        SetClipboardData(CF_HDROP, Some(HANDLE(memory.0))).map_err(|_| FAILED)?;
    }
    forget(memory);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explorer_paths_are_double_terminated_and_keep_unicode() {
        let names = path_list(&[
            Path::new(r"\\?\C:\Temp\中文 🎨.txt"),
            Path::new(r"\\?\UNC\server\share\文件夹"),
            Path::new(r"D:\space here\file.txt"),
        ])
        .unwrap();
        assert_eq!(
            String::from_utf16(&names).unwrap(),
            "C:\\Temp\\中文 🎨.txt\0\\\\server\\share\\文件夹\0D:\\space here\\file.txt\0\0"
        );
    }

    #[test]
    fn invalid_path_lists_fail_before_opening_the_clipboard() {
        assert!(path_list(&[]).is_err());
        for path in ["file", r"C:relative", "C:\\name\0C:\\other"] {
            assert!(path_list(&[Path::new(r"C:\valid.txt"), Path::new(path)]).is_err());
        }
    }
}
