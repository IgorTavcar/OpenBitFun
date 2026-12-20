//! Coordinate APIs used alongside WGC must see the same physical pixels on
//! Desktop and CLI. Never change the process default or leak a DPI context
//! back into a reused blocking worker.
use openbitfun_agent_tools::computer_use_host::error::{OpenBitFunError, OpenBitFunResult};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::UI::HiDpi::{
    GetWindowDpiAwarenessContext, PhysicalToLogicalPointForPerMonitorDPI,
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

pub(super) struct DpiScope(DPI_AWARENESS_CONTEXT);

pub(super) fn physical_pixels() -> OpenBitFunResult<DpiScope> {
    enter(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
}

fn enter(context: DPI_AWARENESS_CONTEXT) -> OpenBitFunResult<DpiScope> {
    let previous = unsafe { SetThreadDpiAwarenessContext(context) };
    if previous.0.is_null() {
        return Err(OpenBitFunError::tool(
            "[CAPTURE_GEOMETRY_UNAVAILABLE] Windows could not select the required DPI context",
        ));
    }
    Ok(DpiScope(previous))
}

impl Drop for DpiScope {
    fn drop(&mut self) {
        // DPI_AWARENESS_CONTEXT contains a raw pointer and is !Send.
        unsafe { SetThreadDpiAwarenessContext(self.0) };
    }
}

// PostMessage takes coordinates as the receiver would see them. Window
// hit tests remain physical. Convert only at the message boundary.
pub(super) fn recipient_coordinates(
    hwnd: HWND,
    physical: POINT,
    screen: bool,
) -> OpenBitFunResult<POINT> {
    let mut point = physical;
    let context = unsafe { GetWindowDpiAwarenessContext(hwnd) };
    if context.0.is_null()
        || !unsafe { PhysicalToLogicalPointForPerMonitorDPI(Some(hwnd), &mut point) }.as_bool()
    {
        return Err(OpenBitFunError::tool(
            "[CAPTURE_GEOMETRY_UNAVAILABLE] Cannot map physical pixels to the receiving window",
        ));
    }
    if !screen {
        let _dpi = enter(context)?;
        if !unsafe { ScreenToClient(hwnd, &mut point) }.as_bool() {
            return Err(OpenBitFunError::tool(
                "[CAPTURE_GEOMETRY_UNAVAILABLE] Cannot map the point into the receiving client area",
            ));
        }
    }
    Ok(point)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::HiDpi::{
        AreDpiAwarenessContextsEqual, GetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_UNAWARE,
    };

    #[test]
    fn nested_dpi_guards_restore_the_calling_worker() {
        let current = || unsafe { GetThreadDpiAwarenessContext() };
        let original = current();
        {
            let _outer = enter(DPI_AWARENESS_CONTEXT_UNAWARE).unwrap();
            let outer = current();
            {
                let _pixels = physical_pixels().unwrap();
                assert!(unsafe {
                    AreDpiAwarenessContextsEqual(
                        current(),
                        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
                    )
                }
                .as_bool());
            }
            assert!(unsafe { AreDpiAwarenessContextsEqual(current(), outer) }.as_bool());
        }
        assert!(unsafe { AreDpiAwarenessContextsEqual(current(), original) }.as_bool());
    }
}
