//! Low-rate fallback for virtual display drivers without Desktop Duplication.
//! The caller is still an ordinary user. Never switch desktops or capture the
//! virtual desktop as a whole, even when there appears to be only one screen.

use std::{
    mem::{size_of, size_of_val},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use windows::{
    Win32::{
        Foundation::{E_NOTIMPL, HANDLE},
        Graphics::{
            Dxgi::DXGI_ERROR_UNSUPPORTED,
            Gdi::{
                BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDCW,
                CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDeviceCaps, HBITMAP, HDC,
                HGDIOBJ, HORZRES, SRCCOPY, SelectObject, VERTRES,
            },
        },
        System::{
            RemoteDesktop::{
                WTS_CURRENT_SESSION, WTS_SESSIONSTATE_UNLOCK, WTSActive, WTSFreeMemory, WTSINFOEX_LEVEL1_W, WTSINFOEXW,
                WTSQuerySessionInformationW, WTSSessionInfoEx,
            },
            StationsAndDesktops::{
                CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetProcessWindowStation, GetThreadDesktop,
                GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
            },
            Threading::GetCurrentThreadId,
        },
        UI::WindowsAndMessaging::{
            CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetCursorInfo, GetIconInfo, HICON, ICONINFO, IDC_ARROW,
            LoadCursorW,
        },
    },
    core::{HRESULT, PCWSTR, PWSTR},
};

use super::{
    CURSOR_BAKED, Captured, Frame, FrameSender, Monitor, PixelFormat, Screen, VIEWER_FPS, monitor_signature, now_us,
    paused,
};

/// An earlier denial or transient loss must not become an unsupported
/// result simply because a retry through the older interface says so.
pub(super) fn unsupported(first: Option<HRESULT>, last: HRESULT) -> bool {
    let unavailable = |hr| matches!(hr, E_NOTIMPL | DXGI_ERROR_UNSUPPORTED);
    unavailable(last) && first.is_none_or(unavailable)
}

fn unlocked(s: &WTSINFOEX_LEVEL1_W) -> bool {
    s.SessionId != 0
        && s.UserName[0] != 0
        && s.SessionState == WTSActive
        && s.SessionFlags as u32 == WTS_SESSIONSTATE_UNLOCK
}

fn named(object: HANDLE, expected: &str) -> bool {
    let mut name = [0u16; 64];
    let mut required = 0;
    // SAFETY: name is writable and its capacity is given in bytes.
    let read = unsafe {
        GetUserObjectInformationW(
            object,
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            size_of_val(&name) as u32,
            Some(&mut required),
        )
    };
    read.is_ok()
        && name
            .iter()
            .position(|&c| c == 0)
            .is_some_and(|end| String::from_utf16_lossy(&name[..end]).eq_ignore_ascii_case(expected))
}

/// Recheck the session locally in addition to the supervisor's permission
/// checks. A disconnected session can still have a readable input desktop.
fn interactive() -> bool {
    // SAFETY: the WTS buffer is inspected only after validating its size
    // and level, then freed exactly once. Only OpenInputDesktop returns an
    // owned desktop handle. No desktop is ever made active here.
    unsafe {
        let mut data = PWSTR::null();
        let mut len = 0;
        if WTSQuerySessionInformationW(None, WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut data, &mut len).is_err()
            || data.is_null()
        {
            return false;
        }
        let ok = len as usize >= size_of::<WTSINFOEXW>() && {
            let info = &*data.0.cast::<WTSINFOEXW>();
            info.Level == 1 && unlocked(&info.Data.WTSInfoExLevel1)
        };
        WTSFreeMemory(data.0.cast());
        if !ok
            || !GetProcessWindowStation().is_ok_and(|s| named(HANDLE(s.0), "WinSta0"))
            || !GetThreadDesktop(GetCurrentThreadId()).is_ok_and(|d| named(HANDLE(d.0), "Default"))
        {
            return false;
        }
        let Ok(d) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else { return false };
        let default = named(HANDLE(d.0), "Default");
        let _ = CloseDesktop(d);
        default
    }
}

fn selected(m: &Monitor, mode: u64, held: &AtomicBool, screen: &Arc<Screen>) -> bool {
    // Recheck the lease after the OS calls, which can block during a switch.
    !paused()
        && held.load(Ordering::Acquire)
        && monitor_signature().contains(screen)
        && interactive()
        && m.slot.load(Ordering::Acquire) == 0
        && m.window.load(Ordering::Acquire) == 0
        && m.present.load(Ordering::Acquire)
        && mode == m.mode.load(Ordering::Acquire)
        && held.load(Ordering::Acquire)
        && m.gdi_target.lock().unwrap().as_ref().is_some_and(|target| Arc::ptr_eq(screen, target))
}

/// A top-down, 32-bit DIB. The source DC names this output explicitly,
/// so (0, 0) is the output's corner even for negative desktop coordinates.
#[derive(Default)]
struct Surface {
    src: HDC,
    dst: HDC,
    bitmap: HBITMAP,
    prior: HGDIOBJ,
    pixels: *mut std::ffi::c_void,
    width: i32,
    height: i32,
}

impl Drop for Surface {
    fn drop(&mut self) {
        // SAFETY: same thread that created these objects, also during
        // partial construction. Detach the bitmap before deleting it.
        unsafe {
            if !self.prior.is_invalid() {
                SelectObject(self.dst, self.prior);
            }
            if !self.bitmap.is_invalid() {
                let _ = DeleteObject(self.bitmap.into());
            }
            for dc in [self.dst, self.src] {
                if !dc.is_invalid() {
                    let _ = DeleteDC(dc);
                }
            }
        }
    }
}

impl Surface {
    fn open(screen: &Screen) -> Option<Self> {
        let [left, top, right, bottom] = screen.bounds;
        let (width, height) = (right.checked_sub(left)?, bottom.checked_sub(top)?);
        if width <= 0 || height <= 0 || width.checked_mul(height)?.checked_mul(4).is_none() || screen.device.is_empty()
        {
            return None;
        }
        let mut s = Self { width, height, ..Default::default() };
        let device: Vec<u16> = screen.device.encode_utf16().chain([0]).collect();
        let name = PCWSTR(device.as_ptr());
        // SAFETY: both strings name the same NUL-terminated display.
        unsafe {
            s.src = CreateDCW(name, name, PCWSTR::null(), None);
            if s.src.is_invalid()
                || GetDeviceCaps(Some(s.src), HORZRES) != width
                || GetDeviceCaps(Some(s.src), VERTRES) != height
            {
                return None;
            }
        }
        s.allocate()
    }

    fn allocate(mut self) -> Option<Self> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: self.width,
                biHeight: -self.height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        // SAFETY: all DCs and bitmaps are checked before use and released by Drop.
        unsafe {
            self.dst = CreateCompatibleDC(Some(self.src));
            if self.dst.is_invalid() {
                return None;
            }
            self.bitmap = CreateDIBSection(Some(self.src), &info, DIB_RGB_COLORS, &mut self.pixels, None, 0).ok()?;
            self.prior = SelectObject(self.dst, self.bitmap.into());
        }
        (!self.prior.is_invalid() && !self.pixels.is_null()).then_some(self)
    }

    fn read(&mut self, screen: &Screen) -> Option<&[u8]> {
        // SAFETY: both DCs are valid on this thread. Flush completed GDI
        // writes before borrowing any DIB pixels. The borrow is exclusive
        // until the caller finishes copying and the DIB is still selected.
        unsafe {
            BitBlt(self.dst, 0, 0, self.width, self.height, Some(self.src), 0, 0, SRCCOPY | CAPTUREBLT).ok()?;
            let mut cursor = CURSORINFO { cbSize: size_of::<CURSORINFO>() as u32, ..Default::default() };
            if CURSOR_BAKED.load(Ordering::Relaxed) && GetCursorInfo(&mut cursor).is_ok() {
                pointer(self.dst, screen.bounds, cursor);
            }
            GdiFlush().ok().ok()?;
            Some(std::slice::from_raw_parts(self.pixels.cast(), (self.width * self.height * 4) as usize))
        }
    }
}

fn pointer(dst: HDC, [l, t, r, b]: [i32; 4], cursor: CURSORINFO) {
    let mut info = ICONINFO::default();
    // SAFETY: the cursor is borrowed. GetIconInfo returns two caller-owned
    // bitmap handles, or just a mask for a monochrome cursor.
    unsafe {
        if cursor.flags != CURSOR_SHOWING {
            return;
        }
        let p = cursor.ptScreenPos;
        if !(l..r).contains(&p.x) || !(t..b).contains(&p.y) {
            return;
        }
        let mut icon = HICON(cursor.hCursor.0);
        if GetIconInfo(icon, &mut info).is_err() {
            // An application can replace its cursor between the two calls.
            // Keep the visible position using a shared system cursor.
            let Ok(arrow) = LoadCursorW(None, IDC_ARROW) else { return };
            icon = HICON(arrow.0);
            if GetIconInfo(icon, &mut info).is_err() {
                return;
            }
        }
        let x = (p.x - l).saturating_sub(info.xHotspot as i32);
        let y = (p.y - t).saturating_sub(info.yHotspot as i32);
        let _ = DrawIconEx(dst, x, y, icon, 0, 0, 0, None, DI_NORMAL);
        for bitmap in [info.hbmMask, info.hbmColor] {
            if !bitmap.is_invalid() {
                let _ = DeleteObject(bitmap.into());
            }
        }
    }
}

pub(super) fn capture(m: &Monitor, mode: u64, held: &AtomicBool, tx: &FrameSender<Captured>) {
    let Some(screen) = m.gdi_target.lock().unwrap().clone() else { return };
    if !selected(m, mode, held, &screen) {
        return;
    }
    let Some(mut surface) = Surface::open(&screen) else { return };
    let (width, height) = (surface.width as usize, surface.height as usize);
    tracing::info!("desktop duplication unsupported, using single-display GDI capture");
    while selected(m, mode, held, &screen) {
        let start = Instant::now();
        let captured = now_us();
        let Some(bytes) = surface.read(&screen) else { break };
        let mut data = tx.0.buffer();
        data.clear();
        data.extend_from_slice(bytes);
        // The input desktop or selected output can change during BitBlt.
        if !selected(m, mode, held, &screen) {
            break;
        }
        tx.0.put(Frame { width, height, stride: width * 4, format: PixelFormat::Bgrx, data }, (captured, 0, mode));
        let fps = VIEWER_FPS.load(Ordering::Relaxed).clamp(1, 12);
        std::thread::sleep((Duration::from_secs(1) / fps).saturating_sub(start.elapsed()));
    }
    // Invalidate the last still, including a frame being encoded on the worker.
    if m.mode.compare_exchange(mode, mode.wrapping_add(1), Ordering::AcqRel, Ordering::Acquire).is_ok() {
        m.keyframe.store(true, Ordering::Release);
        tx.0.clear();
        *m.latest.lock().unwrap() = None;
        *m.thumb.lock().unwrap() = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::{
        Foundation::{E_ACCESSDENIED, E_FAIL},
        Graphics::Dxgi::{DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_SESSION_DISCONNECTED},
        System::RemoteDesktop::{WTS_SESSIONSTATE_LOCK, WTSDisconnected},
    };

    #[test]
    fn only_unsupported_duplication_allows_an_alternate_api() {
        for denied in [E_ACCESSDENIED, E_FAIL, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_SESSION_DISCONNECTED] {
            assert!(!unsupported(None, denied));
            assert!(!unsupported(Some(denied), E_NOTIMPL));
            assert!(!unsupported(Some(DXGI_ERROR_UNSUPPORTED), denied));
        }
        assert!(unsupported(None, E_NOTIMPL));
        assert!(unsupported(Some(E_NOTIMPL), DXGI_ERROR_UNSUPPORTED));
    }

    #[test]
    fn active_named_unlocked_session_is_required() {
        let mut s = WTSINFOEX_LEVEL1_W {
            SessionId: 1,
            SessionState: WTSActive,
            SessionFlags: WTS_SESSIONSTATE_UNLOCK as i32,
            ..Default::default()
        };
        assert!(!unlocked(&s));
        s.UserName[0] = 65;
        assert!(unlocked(&s));
        s.SessionFlags = WTS_SESSIONSTATE_LOCK as i32;
        assert!(!unlocked(&s));
        s.SessionFlags = -1;
        assert!(!unlocked(&s));
        s.SessionFlags = WTS_SESSIONSTATE_UNLOCK as i32;
        s.SessionState = WTSDisconnected;
        assert!(!unlocked(&s));
        s.SessionState = WTSActive;
        s.SessionId = 0;
        assert!(!unlocked(&s));
    }

    #[test]
    fn visible_cursor_with_an_expired_handle_uses_display_local_coordinates() {
        // No screen DC, global cursor queries or input injection in this test.
        // SAFETY: the owned memory DC and 128x96 DIB are released by Surface.
        let src = unsafe { CreateCompatibleDC(None) };
        assert!(!src.is_invalid());
        let s = Surface { src, width: 128, height: 96, ..Default::default() }.allocate().unwrap();
        const LEN: usize = 128 * 96 * 4;
        // SAFETY: the DIB has LEN writable bytes. GDI writes are flushed
        // before inspecting them and the slice does not outlive this call.
        unsafe { s.pixels.cast::<u8>().write_bytes(0x7f, LEN) };
        let changed = || unsafe {
            GdiFlush().ok().unwrap();
            std::slice::from_raw_parts(s.pixels.cast::<u8>(), LEN)
                .chunks_exact(4)
                .enumerate()
                .filter(|(_, p)| p[..3] != [0x7f; 3])
                .map(|(i, _)| (i % 128, i / 128))
                .collect::<Vec<_>>()
        };
        let bounds = [-128, -96, 0, 0];
        let mut cursor = CURSORINFO::default();
        cursor.ptScreenPos.x = -80;
        cursor.ptScreenPos.y = -64;
        pointer(s.dst, bounds, cursor);
        assert!(changed().is_empty(), "hidden pointer");
        cursor.flags = CURSOR_SHOWING;
        pointer(s.dst, [0, 0, 128, 96], cursor);
        assert!(changed().is_empty(), "pointer on another display");
        pointer(s.dst, bounds, cursor);
        let pixels = changed();
        assert!(!pixels.is_empty());
        assert!(pixels.iter().any(|&(x, y)| x.abs_diff(48) <= 8 && y.abs_diff(32) <= 8));
    }
}
