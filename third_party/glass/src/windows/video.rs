//! Captures each display with DXGI Desktop Duplication (one thread per display), draws the
//! pointer in (duplication leaves it out; viewers that draw their own go without, see
//! `crate::cursor`), and encodes each on its own thread: on the GPU
//! through Media Foundation where there's a hardware encoder, else with OpenH264. A single
//! window is streamed by cropping its display's picture to it each frame (so it has to be
//! on screen; what's in front of it shows). Coordinates are physical pixels: the process
//! is per-monitor DPI aware.

mod gdi;
mod hdr;
mod mf;
mod top_windows;

use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use glass_proto::MAX_STREAMS;
use tokio::sync::broadcast;
use tracing::{info, warn};
use windows::Win32::Foundation::{HMODULE, LPARAM, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
    D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, D3D11CreateDevice, ID3D11Device,
    ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Gdi::{
    DEVMODEW, DISPLAY_DEVICEW, DISPLAY_DEVICE_ACTIVE, DM_DISPLAYORIENTATION, ENUM_CURRENT_SETTINGS,
    EnumDisplayDevicesW, EnumDisplayMonitors,
    EnumDisplaySettingsW, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::EDD_GET_DEVICE_INTERFACE_NAME;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ERROR_NOT_FOUND, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
    DXGI_OUTDUPL_MOVE_RECT, DXGI_OUTDUPL_POINTER_SHAPE_INFO, DXGI_OUTPUT_DESC, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1, IDXGIOutput5,
    IDXGIOutputDuplication, IDXGIResource,
};
use windows::core::{BOOL, Interface, PCWSTR};

use super::clock::now_us;
use crate::mailbox::{FrameSender, Mailbox};
use crate::media::VideoSource;
pub use crate::media::{AudioPackets, DisplayInfo, EncodedFrame, Layout};
use crate::soft_encode::{Encoder, Frame, PixelFormat};
use crate::win_capture::{Crop, HardwarePolicy, Rotation, SteadySize, StillRefine, blit, encode_wait, window_crop};

/// How long an encoder waits for a new frame before checking for a keyframe request it
/// can satisfy by re-encoding the last one (static screens produce no new frames).
const IDLE_POLL: Duration = Duration::from_millis(100);
/// How long a capture thread waits for the desktop to change before looking again.
const ACQUIRE_MS: u32 = 100;
/// OpenH264 keeps up with 60 frames a second at most; the hardware encoder takes what
/// viewers ask for (crate::refresh).
const SOFTWARE_MAX_FPS: u32 = 60;
/// How soon an encoder that couldn't be made, or couldn't encode, is tried again.
const ENCODER_RETRY: Duration = Duration::from_secs(1);

/// What goes with a picture: capture time, window crop (0 for the whole display),
/// and the display mode revision. A picture is on its way for a while, and the target can change
/// meanwhile: only the encoder can tell it's no longer what's wanted.
type Captured = (u64, u32, u64);

pub struct VideoConfig {
    pub fps: i32,
    pub bitrate: i32,
    pub scale: f64,
}

/// A rectangle on the desktop, in physical pixels.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

struct Monitor {
    info: Mutex<DisplayInfo>,
    /// The output's GDI name and attached monitor interfaces. GDI can give
    /// another panel the same display name after a hotplug.
    device: String,
    interfaces: Vec<Vec<u16>>,
    /// An unplugged display reserves its id, but releases both worker threads.
    present: AtomicBool,
    /// Invalidate even a cached still frame when rotation, mode or presence changes.
    mode: AtomicU64,
    /// Stream number this monitor is sent as, or -1 when not shown.
    slot: AtomicI32,
    /// Exactly the screen selected by this user-session viewer. Replacing
    /// the target invalidates in-flight GDI reads even for the same id.
    gdi_target: Mutex<Option<Arc<Screen>>>,
    /// A window streamed instead of the whole display (its id), or 0.
    window: AtomicU32,
    keyframe: AtomicBool,
    /// Adaptive target bitrate; the encoder thread applies changes.
    bitrate: AtomicU32,
    /// The latest picture in BGRA, kept only while sharp text wants lossless refreshes.
    latest: Mutex<Option<Arc<crate::lossless::RawFrame>>>,
    /// Bumped with each new captured picture.
    generation: AtomicU64,
    /// A small picture for display previews, refreshed while viewers want them.
    thumb: Mutex<Option<(Instant, Arc<crate::lossless::RawFrame>)>>,
}

/// Pictures (display previews, agents' screenshots) are wanted until then; each request
/// extends it. Kept at up to PICTURE_MAX and scaled down further on request.
static THUMBS_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);
const THUMB_EVERY: Duration = Duration::from_millis(300);
const PICTURE_MAX: [u32; 2] = [1600, 1600];

/// Nobody needs pictures: no display is duplicated, and the encode loops hold no frames
/// or encoders. Only in the host: the secure-desktop helper has its own pause.
static IDLE: AtomicBool = AtomicBool::new(false);
// Each OpenBitFun media process has one viewer and one active display.
static WANT_HEVC: AtomicBool = AtomicBool::new(false);

pub fn supports_hevc() -> bool {
    !std::env::var("GLASS_ENCODER").is_ok_and(|e| e.eq_ignore_ascii_case("software")) && mf::available(true)
}

/// This process's capture has nobody to capture for.
fn paused() -> bool {
    IDLE.load(Ordering::Relaxed)
}

/// Whether the displays should be duplicated: someone holds the capture, or a picture or a
/// display's changes were asked for lately.
fn capture_wanted(held: bool, pictures: bool) -> bool {
    held || pictures
}

/// Lossless refreshes wanted (sharp text): keep a BGRA copy of each new picture.
static FULL_COLOUR: AtomicBool = AtomicBool::new(false);

/// The frame rate viewers want (crate::refresh): 60, or up to 120 for fast screens.
static VIEWER_FPS: AtomicU32 = AtomicU32::new(crate::refresh::DEFAULT);

/// Monitor rects for input mapping, by display id.
static RECTS: Mutex<Vec<Option<(Rect, u32)>>> = Mutex::new(Vec::new());

pub fn rect_of(id: u32) -> Option<Rect> {
    RECTS.lock().unwrap().get(id as usize).copied().flatten().map(|(rect, _)| rect)
}

/// Windows capture and pointer coordinates stay in physical desktop pixels.
/// The viewer uses this factor only when converting scroll distances to points.
pub fn display_scale(id: u32) -> f32 {
    RECTS.lock().unwrap().get(id as usize).copied().flatten()
        .map_or(1.0, |(_, dpi)| dpi as f32 / 96.0)
}

/// The outputs attached to the desktop, in adapter order: (GDI name, desktop rect).
fn outputs() -> Result<Vec<(String, Rect)>> {
    let mut out = Vec::new();
    for_each_output(|_, _, desc| {
        out.push((device_name(&desc), desktop_rect(&desc)));
        false
    })?;
    Ok(out)
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct Screen {
    device: String,
    interfaces: Vec<Vec<u16>>,
    bounds: [i32; 4],
    dpi: u32,
    rotation: u32,
}

impl Screen {
    fn identifies(&self, device: &str, interfaces: &[Vec<u16>]) -> bool {
        self.device == device && self.interfaces == interfaces
    }

    fn matches(&self, device: &str, r: Rect) -> bool {
        self.device == device && self.bounds == [r.x as i32, r.y as i32, (r.x + r.w) as i32, (r.y + r.h) as i32]
    }
}

// Keep OS interface paths local. Only opaque numeric ids leave this process.
// A cloned desktop may have multiple physical outputs behind one GDI name.
fn monitor_interfaces(device: &str) -> Vec<Vec<u16>> {
    let name: Vec<_> = device.encode_utf16().chain([0]).collect();
    let mut ids = Vec::new();
    for index in 0.. {
        let mut panel = DISPLAY_DEVICEW { cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32, ..Default::default() };
        // SAFETY: name is NUL-terminated, panel is initialized and writable.
        if !unsafe { EnumDisplayDevicesW(PCWSTR(name.as_ptr()), index, &mut panel, EDD_GET_DEVICE_INTERFACE_NAME) }.as_bool() {
            break;
        }
        if panel.StateFlags.contains(DISPLAY_DEVICE_ACTIVE) {
            ids.push(panel.DeviceID.into_iter().take_while(|&v| v != 0).collect());
        }
    }
    ids.sort_unstable();
    ids
}

/// Include effective DPI and orientation: even a 180° rotation has the same rect.
fn monitor_signature() -> Vec<Screen> {
    unsafe extern "system" fn add(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> BOOL {
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        // SAFETY: list is the Vec passed to EnumDisplayMonitors below, alive for its
        // duration; info is a MONITORINFOEXW with its size set, as GetMonitorInfoW wants.
        unsafe {
            if GetMonitorInfoW(monitor, (&raw mut info).cast::<MONITORINFO>()).as_bool() {
                let len = info.szDevice.iter().position(|&c| c == 0).unwrap_or(info.szDevice.len());
                let r = info.monitorInfo.rcMonitor;
                let list = &mut *(list.0 as *mut Vec<Screen>);
                let (mut x, mut y) = (96, 96);
                let dpi = if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y).is_ok() && x > 0 { x } else { 96 };
                let mut mode = DEVMODEW { dmSize: std::mem::size_of::<DEVMODEW>() as u16, ..Default::default() };
                // szDevice is NUL-terminated; read the display union only when the
                // driver says the orientation field is present.
                let rotation = if len < info.szDevice.len()
                    && EnumDisplaySettingsW(PCWSTR(info.szDevice.as_ptr()), ENUM_CURRENT_SETTINGS, &mut mode).as_bool()
                    && mode.dmFields.contains(DM_DISPLAYORIENTATION)
                {
                    mode.Anonymous1.Anonymous2.dmDisplayOrientation.0
                } else { 0 };
                let device = String::from_utf16_lossy(&info.szDevice[..len]);
                list.push(Screen {
                    interfaces: monitor_interfaces(&device), device,
                    bounds: [r.left, r.top, r.right, r.bottom], dpi, rotation,
                });
            }
        }
        BOOL(1)
    }
    let mut list: Vec<Screen> = Vec::new();
    // SAFETY: the callback only runs during the call, while list is borrowed.
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(add), LPARAM(&raw mut list as isize)) };
    list.sort();
    list
}

/// Calls `f` for each output attached to the desktop until it returns true.
fn for_each_output(mut f: impl FnMut(&IDXGIAdapter1, &IDXGIOutput1, DXGI_OUTPUT_DESC) -> bool) -> Result<()> {
    // SAFETY: plain COM calls; every interface is reference counted by windows-rs.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().context("CreateDXGIFactory1")?;
        for a in 0.. {
            let adapter = match factory.EnumAdapters1(a) {
                Ok(adapter) => adapter,
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => return Err(e).context("EnumAdapters1"),
            };
            for o in 0.. {
                let Ok(output) = adapter.EnumOutputs(o) else { break };
                let Ok(desc) = output.GetDesc() else { continue };
                if !desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                let Ok(output) = output.cast::<IDXGIOutput1>() else { continue };
                if f(&adapter, &output, desc) {
                    return Ok(());
                }
            }
        }
    }
    Ok(())
}

fn device_name(desc: &DXGI_OUTPUT_DESC) -> String {
    let len = desc.DeviceName.iter().position(|&c| c == 0).unwrap_or(desc.DeviceName.len());
    String::from_utf16_lossy(&desc.DeviceName[..len])
}

fn desktop_rect(desc: &DXGI_OUTPUT_DESC) -> Rect {
    let r = desc.DesktopCoordinates;
    Rect {
        x: r.left as f64,
        y: r.top as f64,
        w: (r.right - r.left) as f64,
        h: (r.bottom - r.top) as f64,
    }
}

/// The pointer, shared by every display's capture: duplication sends a new shape only to
/// the display the pointer was on when it changed.
#[derive(Default)]
struct Pointer {
    shape: Option<Arc<PointerShape>>,
}

static POINTER: Mutex<Pointer> = Mutex::new(Pointer { shape: None });

/// Draw the pointer into the picture (`crate::cursor` decides). The secure-desktop helper
/// is its own process and never hears otherwise: it always does.
static CURSOR_BAKED: AtomicBool = AtomicBool::new(true);
/// When the pointer last went back into the picture: pictures from before then (an
/// agent's screenshot) don't have it.
static BAKED_SINCE: Mutex<Option<Instant>> = Mutex::new(None);

struct PointerShape {
    kind: u32,
    width: usize,
    height: usize,
    pitch: usize,
    data: Vec<u8>,
}

const SHAPE_MONOCHROME: u32 = 1;
const SHAPE_COLOR: u32 = 2;
const SHAPE_MASKED_COLOR: u32 = 4;

/// Draws `shape` with its top-left at (`x`, `y`) into a BGRA picture.
fn draw_pointer(pixels: &mut [u8], width: usize, height: usize, stride: usize, shape: &PointerShape, x: i32, y: i32) {
    // Monochrome shapes hold an AND mask over an XOR mask, each `height / 2` rows.
    let rows = if shape.kind == SHAPE_MONOCHROME { shape.height / 2 } else { shape.height };
    for row in 0..rows {
        let py = y + row as i32;
        if py < 0 || py as usize >= height {
            continue;
        }
        for col in 0..shape.width {
            let px = x + col as i32;
            if px < 0 || px as usize >= width {
                continue;
            }
            let at = py as usize * stride + px as usize * 4;
            let Some(dst) = pixels.get_mut(at..at + 4) else { continue };
            match shape.kind {
                SHAPE_MONOCHROME => {
                    let bit = |r: usize| shape.data.get(r * shape.pitch + col / 8).is_some_and(|b| b & (0x80 >> (col % 8)) != 0);
                    let (and, xor) = (bit(row), bit(row + rows));
                    for c in &mut dst[..3] {
                        *c = (if and { *c } else { 0 }) ^ if xor { 0xFF } else { 0 };
                    }
                }
                SHAPE_COLOR | SHAPE_MASKED_COLOR => {
                    let s = row * shape.pitch + col * 4;
                    let Some(src) = shape.data.get(s..s + 4) else { continue };
                    if shape.kind == SHAPE_COLOR {
                        let a = src[3] as u32;
                        for i in 0..3 {
                            dst[i] = ((src[i] as u32 * a + dst[i] as u32 * (255 - a)) / 255) as u8;
                        }
                    } else if src[3] == 0 {
                        dst[..3].copy_from_slice(&src[..3]);
                    } else {
                        for i in 0..3 {
                            dst[i] ^= src[i];
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

/// One display's duplication, with a CPU-readable copy of its latest desktop image.
struct Duplicator {
    /// Display id for capture diagnostics.
    display: u32,
    _device: ID3D11Device,
    context: ID3D11DeviceContext,
    dup: IDXGIOutputDuplication,
    /// An HDR display's desktop (scRGB) turned into SDR.
    hdr: Option<hdr::ToneMap>,
    staging: Option<ID3D11Texture2D>,
    /// The desktop image's size as scanned out (on its side for a portrait display).
    width: usize,
    height: usize,
    /// How to turn the image upright.
    rotation: Rotation,
    mode: u64,
    /// The display's top-left on the desktop, to place windows on it.
    origin: (i32, i32),
    /// A streamed window's size, held while it's being resized.
    window_size: SteadySize,
    /// The part of the picture last sent, and the window it was for.
    sent: Option<Crop>,
    sent_window: u32,
    /// Where the pointer is on this display (its top-left, upright), if it's here and visible.
    pointer: Option<(i32, i32)>,
    /// The staging copy holds a desktop image (not just a pointer move) yet.
    has_image: bool,
    /// Whether the picture last sent has the pointer in it.
    sent_pointer: bool,
}

impl Duplicator {
    /// None only for explicitly unsupported duplication on this output.
    fn new(display: u32, device_name: &str) -> Result<Option<Self>> {
        let mut found = None;
        for_each_output(|adapter, output, desc| {
            if self::device_name(&desc) == device_name {
                let r = desc.DesktopCoordinates;
                found = Some((adapter.clone(), output.clone(), (r.left, r.top)));
                return true;
            }
            false
        })?;
        let (adapter, output, origin) = found.with_context(|| format!("{device_name} isn't attached"))?;
        // SAFETY: plain COM calls on interfaces we hold.
        unsafe {
            let (mut device, mut context) = (None, None);
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .context("D3D11CreateDevice")?;
            let (device, context) = (device.context("no device")?, context.context("no context")?);
            // Asking for FP16 too gets an HDR display's desktop as it is (scRGB), to turn
            // into SDR here; without, Windows' own conversion looks washed out.
            let mut first = None;
            let dup = match output.cast::<IDXGIOutput5>() {
                Ok(output5) => output5
                    .DuplicateOutput1(&device, 0, &[DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT])
                    .or_else(|e| {
                        first = Some(e.code());
                        output.DuplicateOutput(&device)
                    }),
                Err(e) => {
                    if e.code() != windows::Win32::Foundation::E_NOINTERFACE {
                        first = Some(e.code());
                    }
                    output.DuplicateOutput(&device)
                }
            };
            if dup.as_ref().is_err_and(|e| gdi::unsupported(first, e.code())) {
                return Ok(None);
            }
            let dup = dup.context("DuplicateOutput")?;
            let desc = dup.GetDesc();
            let hdr = if desc.ModeDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT {
                Some(hdr::ToneMap::new(&device, &context, device_name)?)
            } else {
                None
            };
            Ok(Some(Self {
                display,
                _device: device,
                context,
                dup,
                hdr,
                staging: None,
                width: desc.ModeDesc.Width as usize,
                height: desc.ModeDesc.Height as usize,
                rotation: Rotation::from_dxgi(desc.Rotation.0),
                mode: 0,
                origin,
                window_size: SteadySize::default(),
                sent: None,
                sent_window: 0,
                pointer: None,
                has_image: false,
                sent_pointer: true,
            }))
        }
    }

    /// Waits for the desktop or pointer to change; copies the picture (all of it, or
    /// `window`'s part when that isn't 0) into `tx` if either did. Errors
    /// (DXGI_ERROR_ACCESS_LOST on a mode change, the lock screen or a UAC prompt) mean the
    /// duplication must be made again.
    fn next(&mut self, tx: &FrameSender<Captured>, window: u32) -> windows::core::Result<()> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        // SAFETY: COM calls; the acquired frame is released before returning.
        unsafe {
            match self.dup.AcquireNextFrame(ACQUIRE_MS, &mut info, &mut resource) {
                Ok(()) => {}
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    // Nothing new on screen, but what's sent may have to change: another
                    // window (or the whole display again), or a resized window settling.
                    // Or the pointer went in or out of the picture.
                    let crop = self.crop(window);
                    if self.has_image
                        && (crop != self.sent || window != self.sent_window || self.sent_pointer != CURSOR_BAKED.load(Ordering::Relaxed))
                        && let Some(crop) = crop
                    {
                        self.copy_out(tx, now_us(), crop, window)?;
                    }
                    return Ok(());
                }
                Err(e) => return Err(e),
            }
            let captured_us = now_us();
            let result = self.take(&info, resource);
            let released = self.dup.ReleaseFrame();
            let changed = result?;
            released?;
            if changed
                && self.has_image
                && let Some(crop) = self.crop(window)
            {
                self.copy_out(tx, captured_us, crop, window)?;
            }
        }
        Ok(())
    }

    /// The part of the upright picture to send: all of it, or where `window` is on this
    /// display. `None` when that window is gone, minimized or elsewhere.
    fn crop(&mut self, window: u32) -> Option<Crop> {
        let (w, h) = self.rotation.upright((self.width, self.height));
        if window == 0 {
            return Some(Crop { x: 0, y: 0, w, h });
        }
        let r = top_windows::frame_rect(window)?;
        let size = self.window_size.update(((r[2] - r[0]) as usize, (r[3] - r[1]) as usize), Instant::now());
        window_crop(r, [self.origin.0, self.origin.1, w as i32, h as i32], size)
    }

    /// Reads the acquired frame: the pointer's shape and position, and the desktop image
    /// into the staging texture. Whether anything visible changed.
    unsafe fn take(&mut self, info: &DXGI_OUTDUPL_FRAME_INFO, resource: Option<IDXGIResource>) -> windows::core::Result<bool> {
        let mut changed = false;
        let baked = CURSOR_BAKED.load(Ordering::Relaxed);
        if info.PointerShapeBufferSize > 0 {
            let mut data = vec![0u8; info.PointerShapeBufferSize as usize];
            let (mut needed, mut shape) = (0u32, DXGI_OUTDUPL_POINTER_SHAPE_INFO::default());
            // SAFETY: data holds PointerShapeBufferSize bytes.
            unsafe { self.dup.GetFramePointerShape(data.len() as u32, data.as_mut_ptr().cast(), &mut needed, &mut shape)? };
            POINTER.lock().unwrap().shape = Some(Arc::new(PointerShape {
                kind: shape.Type,
                width: shape.Width as usize,
                height: shape.Height as usize,
                pitch: shape.Pitch as usize,
                data,
            }));
            changed = baked;
        }
        if info.LastMouseUpdateTime != 0 {
            let p = info.PointerPosition;
            let at = p.Visible.as_bool().then_some((p.Position.x, p.Position.y));
            // Without the pointer in the picture, moving it changes nothing to encode.
            changed |= baked && at != self.pointer;
            self.pointer = at;
        }
        if info.LastPresentTime != 0
            && let Some(resource) = resource
        {
            let mut texture: ID3D11Texture2D = resource.cast()?;
            if let Some(hdr) = &mut self.hdr {
                texture = hdr.run(&texture).map_err(|e| {
                    warn!("display {}: HDR: {e:#}", self.display);
                    windows::core::Error::from(windows::Win32::Foundation::E_FAIL)
                })?;
            }
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            // SAFETY: desc is a plain out-parameter.
            unsafe { texture.GetDesc(&mut desc) };
            let mut whole = !self.has_image;
            if self.staging.is_none() || (desc.Width as usize, desc.Height as usize) != (self.width, self.height) {
                self.staging = Some(self.make_staging(desc.Width, desc.Height)?);
                (self.width, self.height) = (desc.Width as usize, desc.Height as usize);
                whole = true;
            }
            // SAFETY: the frame is still acquired.
            let scanned = unsafe { self.scanned_rects(info) };
            let staging = self.staging.as_ref().unwrap();
            // Only what changed comes back from the GPU: the staging texture keeps the rest
            // from earlier frames, each of which brought its own changes. A typing desktop
            // changes a few lines, not 8 MB of a 1080p screen every frame.
            match scanned.as_deref() {
                Some(rects) if !whole && !rects.is_empty() && covered(rects, (self.width, self.height)) < 0.6 => {
                    for b in rects.iter().filter_map(|&r| texture_box(r, (self.width, self.height))) {
                        // SAFETY: the box lies within both textures, which are the same size
                        // and format.
                        unsafe { self.context.CopySubresourceRegion(staging, 0, b.left, b.top, 0, &texture, 0, Some(&b)) };
                    }
                }
                // SAFETY: both textures are the same size and format.
                _ => unsafe { self.context.CopyResource(staging, &texture) },
            }
            self.has_image = true;
            changed = true;
        }
        Ok(changed)
    }

    /// Where the acquired frame changed (moved areas' destinations, and dirty areas), as
    /// the display scans out (not turned upright); `None` when Duplication doesn't say. Must
    /// be called before ReleaseFrame.
    unsafe fn scanned_rects(&self, info: &DXGI_OUTDUPL_FRAME_INFO) -> Option<Vec<RECT>> {
        let size = info.TotalMetadataBufferSize as usize;
        if size == 0 {
            return None;
        }
        let mut out = Vec::new();
        let mut push = |r: RECT| out.push(r);
        let mut moves = vec![DXGI_OUTDUPL_MOVE_RECT::default(); size / std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>() + 1];
        let mut need = 0u32;
        let bytes = std::mem::size_of_val(moves.as_slice()) as u32;
        // SAFETY: the buffer holds `bytes`; Duplication says how much it filled.
        unsafe { self.dup.GetFrameMoveRects(bytes, moves.as_mut_ptr(), &mut need) }.ok()?;
        for m in &moves[..(need as usize / std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>()).min(moves.len())] {
            push(m.DestinationRect);
        }
        let mut dirty = vec![RECT::default(); size / std::mem::size_of::<RECT>() + 1];
        let bytes = std::mem::size_of_val(dirty.as_slice()) as u32;
        // SAFETY: as above.
        unsafe { self.dup.GetFrameDirtyRects(bytes, dirty.as_mut_ptr(), &mut need) }.ok()?;
        for &r in &dirty[..(need as usize / std::mem::size_of::<RECT>()).min(dirty.len())] {
            push(r);
        }
        Some(out)
    }

    fn make_staging(&self, width: u32, height: u32) -> windows::core::Result<ID3D11Texture2D> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut texture = None;
        // SAFETY: desc describes a valid staging texture.
        unsafe { self._device.CreateTexture2D(&desc, None, Some(&mut texture))? };
        Ok(texture.expect("CreateTexture2D returned no texture"))
    }

    /// Copies `crop` of the staging image, turned upright and with the pointer drawn in,
    /// into the next mailbox frame.
    unsafe fn copy_out(&mut self, tx: &FrameSender<Captured>, captured_us: u64, crop: Crop, window: u32) -> windows::core::Result<()> {
        let staging = self.staging.as_ref().expect("has_image without staging");
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: the staging texture is CPU-readable; it's unmapped below.
        unsafe { self.context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))? };
        let scanned = (self.width, self.height);
        let (width, height) = (crop.w, crop.h);
        let mut pixels = tx.0.buffer();
        // SAFETY: a mapped staging texture is RowPitch × height readable bytes.
        let src = unsafe { std::slice::from_raw_parts(mapped.pData as *const u8, mapped.RowPitch as usize * self.height) };
        blit(src, scanned, mapped.RowPitch as usize, self.rotation, crop, &mut pixels);
        self.sent = Some(crop);
        self.sent_window = window;
        // SAFETY: mapped above.
        unsafe { self.context.Unmap(staging, 0) };
        // Duplication gives the pointer's position and shape the way the desktop is seen
        // (upright), so it's drawn after turning the picture.
        self.sent_pointer = CURSOR_BAKED.load(Ordering::Relaxed);
        let shape = POINTER.lock().unwrap().shape.clone();
        if self.sent_pointer
            && let (Some((x, y)), Some(shape)) = (self.pointer, shape)
        {
            draw_pointer(&mut pixels, width, height, width * 4, &shape, x - crop.x as i32, y - crop.y as i32);
        }
        tx.0.put(
            Frame {
                width,
                height,
                stride: width * 4,
                format: PixelFormat::Bgrx,
                data: pixels,
            },
            (captured_us, window, self.mode),
        );
        Ok(())
    }
}

/// Duplicates one display for as long as the host runs, making the duplication again
/// whenever it's lost (resolution changes, the lock screen, UAC prompts, sleep).
fn capture_loop(id: usize, device: String, monitor: Arc<Monitor>, tx: FrameSender<Captured>, held: Arc<AtomicBool>) {
    let mut failing_since: Option<Instant> = None;
    loop {
        // Nothing's captured while nobody's being sent it (in the secure-desktop helper too).
        while paused() && monitor.present.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(25));
        }
        if !monitor.present.load(Ordering::Acquire) {
            // Dropping the sole FrameSender also stops the encoder.
            return;
        }
        let mode = monitor.mode.load(Ordering::Acquire);
        if monitor_interfaces(&device) != monitor.interfaces {
            // A replacement must receive its own id from follow_displays.
            std::thread::sleep(Duration::from_millis(100));
            continue;
        }
        let mut dup = match Duplicator::new(id as u32, &device) {
            Ok(Some(mut d)) => {
                d.mode = mode;
                let (w, h) = d.rotation.upright((d.width, d.height));
                match d.rotation {
                    Rotation::None => info!("screen {id} ({device}): capturing {w}x{h}"),
                    r => info!("screen {id} ({device}): capturing {w}x{h}, turned upright ({r:?})"),
                }
                failing_since = None;
                d
            }
            Ok(None) => {
                if failing_since.is_none() {
                    warn!("screen {id}: desktop duplication unsupported");
                    failing_since = Some(Instant::now());
                }
                gdi::capture(&monitor, mode, &held, &tx);
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            Err(e) => {
                // The secure desktop (lock screen, UAC) can't be duplicated by this user:
                // say so once, then keep trying quietly until it's gone.
                if failing_since.is_none() {
                    warn!("screen {id} ({device}): {e:#}; retrying");
                    failing_since = Some(Instant::now());
                }
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
        };
        loop {
            // A new duplication next time starts with the whole picture.
            if paused() || mode != monitor.mode.load(Ordering::Acquire) || !monitor.present.load(Ordering::Acquire) {
                break;
            }
            if let Err(e) = dup.next(&tx, monitor.window.load(Ordering::Relaxed)) {
                info!("screen {id}: duplication ended ({e}); starting it again");
                break;
            }
        }
    }
}

pub struct Video {
    config: VideoConfig,
    frames: broadcast::Sender<Arc<EncodedFrame>>,
    monitors: Mutex<Option<Vec<Arc<Monitor>>>>,
    shown: Mutex<Vec<u32>>,
    /// The monitors as of the last look (`monitor_signature`), to notice changes.
    seen: Mutex<Vec<Screen>>,
    on_resize: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// A viewer or a recording needs pictures (`crate::media::hold_capture`).
    held: Arc<AtomicBool>,
    /// The host's, which stops capturing when nobody needs pictures; the helper's doesn't.
    suspends: bool,
}

impl Video {
    pub fn new(
        config: VideoConfig,
        frames: broadcast::Sender<Arc<EncodedFrame>>,
        audio: Option<AudioPackets>,
    ) -> Self {
        if let Some(audio) = audio {
            super::audio::start(audio);
        }
        Self { suspends: true, ..Self::build(config, frames) }
    }

    /// Capture and encode only, no audio: the secure-desktop helper (system audio stays in
    /// the user's session, not this SYSTEM process). See `windows::secure`.
    pub fn for_helper(config: VideoConfig, frames: broadcast::Sender<Arc<EncodedFrame>>) -> Self {
        Self::build(config, frames)
    }

    fn build(config: VideoConfig, frames: broadcast::Sender<Arc<EncodedFrame>>) -> Self {
        super::dpi_aware();
        Self {
            config,
            frames,
            monitors: Mutex::new(None),
            shown: Mutex::new(Vec::new()),
            seen: Mutex::new(Vec::new()),
            on_resize: Mutex::new(None),
            held: Arc::new(AtomicBool::new(false)),
            suspends: false,
        }
    }

    /// Stops duplicating when nobody needs pictures, and starts again when someone does.
    /// Called whenever that may have changed, and once a second (`heal`).
    fn sync_idle(&self) {
        if !self.suspends {
            return;
        }
        if self.monitors.lock().unwrap().is_none() { return; }
        let pictures = THUMBS_UNTIL.lock().unwrap().is_some_and(|t| t > Instant::now());
        let idle = !capture_wanted(self.held.load(Ordering::SeqCst), pictures);
        if IDLE.swap(idle, Ordering::SeqCst) != idle {
            if idle {
                info!("capture stopped: nobody is viewing or recording");
            } else {
                super::wake_displays();
                info!("capture started again");
            }
        }
    }

    pub fn streams(&self) -> Vec<DisplayInfo> {
        let monitors = self.monitors.lock().unwrap();
        let Some(monitors) = monitors.as_ref() else {
            return Vec::new();
        };
        self.shown
            .lock()
            .unwrap()
            .iter()
            .filter_map(|&id| monitors.get(id as usize))
            .filter(|m| m.present.load(Ordering::Acquire))
            .filter_map(|m| match m.window.load(Ordering::Relaxed) {
                0 => Some(m.info.lock().unwrap().clone()),
                window => top_windows::frame_rect(window).map(|r| window_stream(window, r)),
            })
            .collect()
    }

    pub fn request_keyframe(&self, stream: Option<u8>) {
        if let Some(monitors) = self.monitors.lock().unwrap().as_ref() {
            for m in monitors {
                let slot = m.slot.load(Ordering::Relaxed);
                if slot >= 0 && stream.is_none_or(|s| s as i32 == slot) {
                    m.keyframe.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    pub fn set_layout(&self, layout: Layout) -> Result<Vec<DisplayInfo>> {
        let monitors = self.ensure_started()?;
        let present = |m: &Arc<Monitor>| m.present.load(Ordering::Relaxed);
        let ids: Vec<u32> = match layout {
            Layout::Single(Some(id)) => {
                anyhow::ensure!(monitors.get(id as usize).is_some_and(present), "unknown display");
                vec![id]
            }
            Layout::Single(None) => {
                let main = monitors.iter().position(|m| present(m) && m.info.lock().unwrap().main);
                vec![main.or_else(|| monitors.iter().position(present)).context("no displays")? as u32]
            }
            Layout::App { .. } => anyhow::bail!("app links aren't available on Windows yet"),
            Layout::Window(window) => {
                let rect = top_windows::frame_rect(window).context("that window is gone (or minimized)")?;
                vec![display_for(&monitors, rect).context("that window isn't on a display")?]
            }
            Layout::All => {
                // Left to right, then top to bottom, like the desktop arrangement.
                let mut all: Vec<(u32, f64, f64)> = monitors
                    .iter()
                    .enumerate()
                    .filter(|(_, m)| present(m))
                    .take(MAX_STREAMS)
                    .map(|(i, m)| {
                        let info = m.info.lock().unwrap();
                        (i as u32, info.x, info.y)
                    })
                    .collect();
                all.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.2.total_cmp(&b.2)));
                all.into_iter().map(|(i, ..)| i).collect()
            }
        };
        for m in &monitors {
            m.slot.store(-1, Ordering::Relaxed);
            *m.gdi_target.lock().unwrap() = None;
            m.window.store(0, Ordering::Relaxed);
        }
        // The window's display crops to it before it's shown, so no frame of the whole
        // display goes out as the window.
        if let Layout::Window(window) = layout {
            monitors[ids[0] as usize].window.store(window, Ordering::Relaxed);
        }
        if self.suspends && matches!(layout, Layout::Single(_)) {
            // Bind the fallback to the announced geometry, DPI and rotation.
            // A layout refresh must confirm even a same-size mode change.
            let m = &monitors[ids[0] as usize];
            let expected = self.seen.lock().unwrap().iter()
                .find(|s| s.identifies(&m.device, &m.interfaces))
                .cloned();
            if let Some(screen) = expected && rect_of(ids[0]).is_some_and(|r| screen.matches(&m.device, r)) {
                *m.gdi_target.lock().unwrap() = Some(Arc::new(screen));
            }
        }
        for (slot, &id) in ids.iter().enumerate() {
            // The keyframe first: whoever sees the slot sees that it's wanted.
            monitors[id as usize].keyframe.store(true, Ordering::Relaxed);
            monitors[id as usize].slot.store(slot as i32, Ordering::Release);
        }
        *self.shown.lock().unwrap() = ids.clone();
        drop(monitors);
        Ok(self.streams())
    }

    /// Windows that can be streamed on their own, front to back.
    pub fn windows(&self) -> Result<Vec<crate::media::WindowInfo>> {
        Ok(top_windows::list())
    }

    /// Keeps a streamed window's stream on the display it's mostly on as it's moved.
    fn follow_window(&self) {
        let guard = self.monitors.lock().unwrap();
        let Some(monitors) = guard.as_ref() else {
            return;
        };
        let Some(from) = monitors.iter().position(|m| m.window.load(Ordering::Relaxed) != 0) else {
            return;
        };
        let window = monitors[from].window.load(Ordering::Relaxed);
        // Gone: the server's watcher goes back to a display.
        let Some(rect) = top_windows::frame_rect(window) else {
            return;
        };
        let Some(to) = display_for(monitors, rect) else {
            return;
        };
        if to as usize == from {
            return;
        }
        info!("window {window} moved to display {to}");
        // The old display stops before the new one starts (and a frame of its still being
        // encoded is dropped, see `encode_loop`), so stream 0 never has two encoders feeding it.
        monitors[from].slot.store(-1, Ordering::Release);
        monitors[from].window.store(0, Ordering::Relaxed);
        let m = &monitors[to as usize];
        m.window.store(window, Ordering::Relaxed);
        m.keyframe.store(true, Ordering::Relaxed);
        m.slot.store(0, Ordering::Release);
        *self.shown.lock().unwrap() = vec![to];
    }

    pub fn displays(&self) -> Result<Vec<DisplayInfo>> {
        Ok(self
            .ensure_started()?
            .iter()
            .filter(|m| m.present.load(Ordering::Relaxed))
            .map(|m| m.info.lock().unwrap().clone())
            .collect())
    }

    /// Starts capturing every display the first time it's called.
    fn ensure_started(&self) -> Result<Vec<Arc<Monitor>>> {
        let mut guard = self.monitors.lock().unwrap();
        if let Some(m) = guard.as_ref() {
            return Ok(m.clone());
        }
        let screens = monitor_signature();
        let outputs = outputs()?;
        anyhow::ensure!(!outputs.is_empty(), "no displays to capture (is anyone signed in at the computer?)");
        info!("{} display(s)", outputs.len());
        let mut monitors = Vec::new();
        self.sync_outputs(&mut monitors, outputs, &screens)?;
        *self.seen.lock().unwrap() = screens;
        *guard = Some(monitors.clone());
        Ok(monitors)
    }

    /// Brings `monitors` in line with the attached outputs: a new display gets the next id
    /// (ids already given out never change), one that's gone is marked absent, and the
    /// others follow their desktop rects.
    fn sync_outputs(&self, monitors: &mut Vec<Arc<Monitor>>, outputs: Vec<(String, Rect)>, screens: &[Screen]) -> Result<()> {
        let starting = monitors.is_empty();
        let previous = self.seen.lock().unwrap();
        for m in monitors.iter() {
            let old = previous.iter().find(|s| s.identifies(&m.device, &m.interfaces));
            let current = screens.iter().find(|s| s.identifies(&m.device, &m.interfaces));
            let now = current.is_some();
            if old != current || m.present.load(Ordering::Acquire) != now {
                m.mode.fetch_add(1, Ordering::AcqRel);
                m.keyframe.store(true, Ordering::Release);
                *m.latest.lock().unwrap() = None;
                *m.thumb.lock().unwrap() = None;
            }
            if !now && m.present.swap(false, Ordering::AcqRel) {
                m.slot.store(-1, Ordering::Release);
                info!("display {} ({}) removed", m.info.lock().unwrap().id, m.device);
            }
        }
        drop(previous);
        for (device, r) in outputs {
            let interfaces = screens.iter().find(|s| s.device == device)
                .map_or_else(|| monitor_interfaces(&device), |s| s.interfaces.clone());
            if let Some(index) = monitors.iter().position(|m| m.device == device && m.interfaces == interfaces) {
                let m = &monitors[index];
                if !m.present.load(Ordering::Acquire) {
                    info!("display {index} ({device}) is back");
                    let restored = self.start_monitor(index, device, interfaces, r)?;
                    restored.bitrate.store(m.bitrate.load(Ordering::Relaxed), Ordering::Relaxed);
                    monitors[index] = restored;
                    continue;
                }
                let mut info = m.info.lock().unwrap();
                let rect = Rect { x: info.x, y: info.y, w: info.points_width, h: info.points_height };
                if rect != r {
                    info!("display {} ({device}): now {}x{} at {}, {}", info.id, r.w, r.h, r.x, r.y);
                }
                info.x = r.x;
                info.y = r.y;
                (info.points_width, info.points_height) = (r.w, r.h);
                (info.width, info.height) = (r.w as usize, r.h as usize);
                info.main = r.x == 0.0 && r.y == 0.0;
                continue;
            }
            let id = monitors.len();
            if !starting {
                info!("display {id} ({device}) added: {}x{} at {}, {}", r.w, r.h, r.x, r.y);
            }
            monitors.push(self.start_monitor(id, device, interfaces, r)?);
        }
        *RECTS.lock().unwrap() = monitors
            .iter()
            .map(|m| {
                if !m.present.load(Ordering::Acquire) {
                    return None;
                }
                let info = m.info.lock().unwrap();
                let rect = Rect { x: info.x, y: info.y, w: info.points_width, h: info.points_height };
                let dpi = screens.iter().find(|s| s.device == m.device).map_or(96, |s| s.dpi);
                Some((rect, dpi))
            })
            .collect();
        Ok(())
    }

    /// A monitor and its capture and encode threads.
    fn start_monitor(&self, i: usize, device: String, interfaces: Vec<Vec<u16>>, r: Rect) -> Result<Arc<Monitor>> {
        let monitor = Arc::new(Monitor {
            info: Mutex::new(DisplayInfo {
                id: i as u32,
                width: r.w as usize,
                height: r.h as usize,
                x: r.x,
                y: r.y,
                points_width: r.w,
                points_height: r.h,
                // The primary display has the desktop's origin.
                main: r.x == 0.0 && r.y == 0.0,
                builtin: false,
            }),
            device: device.clone(),
            interfaces,
            present: AtomicBool::new(true),
            mode: AtomicU64::new(0),
            slot: AtomicI32::new(-1),
            gdi_target: Mutex::new(None),
            window: AtomicU32::new(0),
            keyframe: AtomicBool::new(true),
            bitrate: AtomicU32::new(self.config.bitrate as u32),
            latest: Mutex::new(None),
            generation: AtomicU64::new(0),
            thumb: Mutex::new(None),
        });
        let rx = Arc::new(Mailbox::default());
        let tx = FrameSender(rx.clone());
        let (fps, scale) = (self.config.fps as u32, self.config.scale);
        let (frames, m) = (self.frames.clone(), monitor.clone());
        std::thread::Builder::new()
            .name(format!("glass-encode-{i}"))
            .spawn(move || encode_loop(m, rx, frames, fps, scale))?;
        let m = monitor.clone();
        let held = self.held.clone();
        std::thread::Builder::new()
            .name(format!("glass-capture-{i}"))
            .spawn(move || capture_loop(i, device, m, tx, held))
            .context("starting capture thread")?;
        Ok(monitor)
    }

    /// Notices displays plugged in, removed, moved or turned since the last look.
    fn follow_displays(&self) {
        let mut now = monitor_signature();
        if *self.seen.lock().unwrap() == now {
            return;
        }
        let mut guard = self.monitors.lock().unwrap();
        let Some(monitors) = guard.as_mut() else {
            return;
        };
        // DXGI may still describe a removed or unrotated monitor. Only offer
        // outputs whose names *and* bounds agree; retry the others next tick.
        let mut attached = outputs().unwrap_or_else(|e| {
            warn!("displays changed, but listing them failed: {e:#}");
            Vec::new()
        });
        attached.retain(|(device, r)| now.iter().any(|s| s.matches(device, *r)));
        now.retain(|s| attached.iter().any(|(device, r)| s.matches(device, *r)));
        if *self.seen.lock().unwrap() == now {
            return;
        }
        // Invalidate the input worker before publishing new coordinates. The
        // layout reader blocks on monitors until the refresh is complete.
        if let Some(notify) = self.on_resize.lock().unwrap().clone() {
            notify();
        }
        match self.sync_outputs(monitors, attached, &now) {
            Ok(()) => *self.seen.lock().unwrap() = now,
            Err(e) => warn!("displays changed, but refreshing them failed: {e:#}"),
        }
    }
}

/// The present display a window (left, top, right, bottom) overlaps most.
fn display_for(monitors: &[Arc<Monitor>], [l, t, r, b]: [i32; 4]) -> Option<u32> {
    monitors
        .iter()
        .filter(|m| m.present.load(Ordering::Relaxed))
        .map(|m| {
            let i = m.info.lock().unwrap();
            let w = (r as f64).min(i.x + i.points_width) - (l as f64).max(i.x);
            let h = (b as f64).min(i.y + i.points_height) - (t as f64).max(i.y);
            (i.id, w.max(0.0) * h.max(0.0))
        })
        .filter(|&(_, area)| area > 0.0)
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(id, _)| id)
}

/// A streamed window as a stream: its picture size and where it is (for input mapping).
fn window_stream(id: u32, [l, t, r, b]: [i32; 4]) -> DisplayInfo {
    DisplayInfo {
        id,
        width: (r - l) as usize & !1,
        height: (b - t) as usize & !1,
        x: l as f64,
        y: t as f64,
        points_width: (r - l) as f64,
        points_height: (b - t) as f64,
        main: false,
        builtin: false,
    }
}

/// Encodes a monitor's newest picture whenever it's shown and a frame is due: at most the
/// encoder's frame rate, and again on a keyframe request; a still picture is then re-encoded
/// a few times to sharpen it (StillRefine).
fn encode_loop(
    monitor: Arc<Monitor>,
    rx: Arc<Mailbox<Captured>>,
    frames: broadcast::Sender<Arc<EncodedFrame>>,
    fps: u32,
    scale: f64,
) {
    let mut scaler = crate::scale::Scaler::default();
    let mut encoder: Option<VideoEncoder> = None;
    let mut applied_bitrate = 0;
    let mut logged_fps = 0; // the frame rate last logged (it changes with Sharp text)
    let mut last: Option<(Frame, Captured)> = None;
    // The latest picture hasn't been encoded yet (it came sooner than the frame rate allows).
    let mut unsent = false;
    let mut next_due = Instant::now();
    let mut cadence = crate::media::CaptureCadence::default();
    // Frames since the encoder's last keyframe, and since when the screen has been still.
    let (mut since_key, mut still_since) = (0u32, Instant::now());
    // The window being streamed, or 0 for the whole display.
    let mut target = 0;
    // No encoder could be made, or it failed: not again until then.
    let mut retry_at = Instant::now();
    let mut refine = StillRefine::default();
    loop {
        // Another target: the picture held is of the old one; the capture sends a new one.
        let window = monitor.window.load(Ordering::Relaxed);
        if window != target {
            target = window;
            unsent = false;
            if let Some((old, _)) = last.take() {
                rx.recycle(old.data);
            }
            refine.stop();
        }
        let shown = monitor.slot.load(Ordering::Acquire) >= 0;
        let mut wait = encode_wait(shown, unsent, next_due.max(retry_at), Instant::now(), IDLE_POLL);
        if shown
            && !unsent
            && let Some(at) = refine.due_at()
        {
            // Due already but the link's busy: look again shortly, not in a spin.
            wait = wait.min(at.saturating_duration_since(Instant::now()).max(crate::flow::POLL));
        }
        let fresh = match rx.recv_timeout(wait) {
            Ok(f) => Some(f),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return,
        };
        let has_fresh = fresh.is_some();
        if let Some(f) = fresh
            && let Some((old, _)) = last.replace(f)
        {
            rx.recycle(old.data);
        }
        // Nobody needs pictures: nothing is kept. The first frame after it makes a new encoder
        // (and so a keyframe); a picture from before is never sent as if it were now.
        if IDLE.load(Ordering::Relaxed) || !monitor.present.load(Ordering::Acquire) {
            if last.is_some() || encoder.is_some() || has_fresh {
                (last, encoder, unsent) = (None, None, false);
                refine.stop();
                rx.clear();
                *monitor.latest.lock().unwrap() = None;
                *monitor.thumb.lock().unwrap() = None;
            }
            continue;
        }
        unsent |= has_fresh;
        // Previews cover every monitor, shown or not (as a whole). The first one comes from
        // the last frame: a still screen sends no new ones, and screenshots would never work.
        if (has_fresh || monitor.thumb.lock().unwrap().is_none())
            && target == 0
            && THUMBS_UNTIL.lock().unwrap().is_some_and(|t| t > Instant::now())
            && monitor.thumb.lock().unwrap().as_ref().is_none_or(|(at, _)| at.elapsed() >= THUMB_EVERY)
            && let Some((frame, (_, 0, mode))) = last.as_ref()
            && *mode == monitor.mode.load(Ordering::Acquire)
            && let Some(small) = crate::thumbs::downscale(&frame.data, frame.width, frame.height, frame.stride, false, PICTURE_MAX)
        {
            *monitor.thumb.lock().unwrap() = Some((Instant::now(), Arc::new(small)));
        }
        let slot = monitor.slot.load(Ordering::Acquire);
        if slot < 0 {
            continue;
        }
        if has_fresh {
            still_since = Instant::now();
        } else if !unsent
            && encoder.as_ref().is_some_and(|e| e.is_hardware())
            && crate::media::early_keyframe(since_key, still_since.elapsed(), crate::flow::idle(slot as u8))
        {
            // The keyframe the GPU encoder would make soon anyway, now while nothing moves.
            monitor.keyframe.store(true, Ordering::Relaxed);
        }
        let Some((frame, (captured_us, cropped_to, mode))) = last.as_ref() else {
            continue;
        };
        let cropped_to = *cropped_to;
        let mode = *mode;
        // Captured for what was streamed before: a whole display must never go out as a window.
        // Read after the slot, which `set_layout` sets last. The capture sends a new one.
        if cropped_to != monitor.window.load(Ordering::Relaxed) || mode != monitor.mode.load(Ordering::Acquire) {
            if let Some((old, _)) = last.take() {
                rx.recycle(old.data);
            }
            unsent = false;
            continue;
        }
        if has_fresh || monitor.keyframe.load(Ordering::Relaxed) {
            monitor.generation.fetch_add(1, Ordering::Relaxed);
            // Duplication hands over BGRA as is: full colour, nothing to convert back
            // from YUV. Copied only while someone wants it.
            if FULL_COLOUR.load(Ordering::Relaxed)
                && let Some(bgra) = crate::lossless::to_bgra(&frame.data, frame.width, frame.height, frame.stride, false)
            {
                let mut latest = monitor.latest.lock().unwrap();
                // Conversion can finish after an output or desktop was revoked.
                if monitor.mode.load(Ordering::Acquire) != mode || monitor.slot.load(Ordering::Acquire) != slot {
                    continue;
                }
                *latest = Some(Arc::new(crate::lossless::RawFrame {
                    width: frame.width,
                    height: frame.height,
                    bgra,
                    capture_us: *captured_us,
                }));
            }
        }
        if Instant::now() < retry_at {
            continue;
        }
        let wants_key = monitor.keyframe.load(Ordering::Relaxed);
        // The picture already sent, still, is due another pass to sharpen it.
        let refining = !unsent
            && encoder.is_some()
            && refine.due_at().is_some_and(|at| at <= Instant::now())
            && crate::flow::idle(slot as u8);
        // Nothing new, or too soon for it: only a keyframe request or a refinement goes now.
        let ready = Instant::now();
        let early = has_fresh && cadence.arrives_early(ready, next_due);
        if !wants_key && !refining && (!unsent || (ready < next_due && !early)) {
            continue;
        }
        // A viewer's link is still busy (crate::flow): keep the picture and look again
        // shortly; the next frame carries every change since.
        if !wants_key && crate::flow::held(slot as u8) {
            next_due = Instant::now() + crate::flow::HELD_POLL;
            continue;
        }
        // Taken, not just cleared: one asked for since the look above is answered by this frame.
        let wants_key = monitor.keyframe.swap(false, Ordering::Relaxed);

        // Include resampling and encoder setup in this frame's time budget.
        // Charging the full interval after scaling a 4K desktop starves the
        // next capture even when conversion + encoding fit the budget.
        let frame_start = Instant::now();
        let source_size = (frame.width, frame.height);
        let Some(frame) = scaler.scale(frame) else {
            warn!("invalid frame buffer for scaling");
            unsent = false;
            continue;
        };
        let size = (frame.width, frame.height);
        let wanted_fps = fps.min(VIEWER_FPS.load(Ordering::Relaxed)).max(1);
        let mut force = wants_key;
        if encoder
            .as_ref()
            .is_none_or(|e| e.source_size() != size || e.wanted_fps < wanted_fps || e.hevc() != WANT_HEVC.load(Ordering::Acquire) || e.hardware_is_back(size, scale))
        {
            applied_bitrate = monitor.bitrate.load(Ordering::Relaxed);
            encoder = None;
            match VideoEncoder::new(frame.width, frame.height, wanted_fps, applied_bitrate, scale) {
                Ok(e) => {
                    let id = monitor.info.lock().unwrap().id;
                    info!("screen {id}: {}, {}x{} at up to {} fps", e.describe(), size.0, size.1, e.fps());
                    crate::flow::set_frame_rate(slot as u8, e.fps());
                    encoder = Some(e);
                }
                Err(e) => {
                    warn!("encoder: {e:#}");
                    retry_at = Instant::now() + ENCODER_RETRY;
                    monitor.keyframe.store(wants_key, Ordering::Relaxed);
                    continue;
                }
            }
            force = true;
            if target == 0 {
                let mut info = monitor.info.lock().unwrap();
                (info.width, info.height) = source_size;
            }
        }
        let enc = encoder.as_mut().unwrap();
        let target = monitor.bitrate.load(Ordering::Relaxed);
        // Sharp text: fewer, finer frames (rate::paced), without a new encoder (a keyframe).
        let sharp = crate::sharp::active();
        // A downward rate change doesn't require a new MFT or an IDR.
        // Pace the existing encoder, restoring its original rate on recovery.
        let (fps_now, asked) = crate::rate::paced(target, enc.fps().min(wanted_fps), sharp);
        crate::flow::set_frame_rate(slot as u8, fps_now);
        if fps_now != logged_fps {
            logged_fps = fps_now;
            info!("encoding at up to {fps_now} fps{}", if sharp { " (sharp text: fewer, finer frames)" } else { "" });
        }
        if asked != applied_bitrate {
            enc.set_bitrate(asked);
            applied_bitrate = asked;
        }
        let changed = unsent;
        let capture_us = if changed { *captured_us } else { now_us() };
        unsent = false;
        // Re-encoding the picture already sent, only to sharpen it.
        let refining = !changed && !force;
        next_due = cadence.schedule(next_due, frame_start, fps_now, early);

        match enc.encode(frame, force) {
            Ok(Some((data, keyframe))) => {
                // Encoding takes a while. If this stream moved on meanwhile, this frame could
                // land after its new source's keyframe, so it's dropped; and this encoder's
                // next one, being a delta from it, starts over.
                if monitor.slot.load(Ordering::Acquire) != slot
                    || monitor.window.load(Ordering::Relaxed) != cropped_to
                    || monitor.mode.load(Ordering::Acquire) != mode
                {
                    monitor.keyframe.store(true, Ordering::Relaxed);
                    continue;
                }
                since_key = if keyframe { 0 } else { since_key + 1 };
                if refining && !keyframe {
                    refine.sent(data.len(), Instant::now(), fps_now);
                } else {
                    refine.restart(Instant::now(), target, fps_now);
                }
                let _ = frames.send(Arc::new(EncodedFrame {
                    stream: slot as u8,
                    data,
                    keyframe,
                    capture_us,
                    hevc: enc.hevc(),
                    hardware: enc.is_hardware(),
                    refresh: !changed,
                }));
            }
            Ok(None) => {
                if refining {
                    refine.sent(0, Instant::now(), fps_now);
                }
            }
            Err(e) => {
                if refining {
                    refine.sent(0, Instant::now(), fps_now);
                }
                warn!("encode: {e:#}");
                if enc.hevc() {
                    // One broken HEVC MFT must not disable hardware AVC.
                    WANT_HEVC.store(false, Ordering::Release);
                    encoder = None;
                    monitor.keyframe.store(true, Ordering::Relaxed);
                } else if enc.is_hardware() {
                    // Drop it; the picture goes again through OpenH264, as a keyframe.
                    let rest = HARDWARE.lock().unwrap().failed(Instant::now(), enc.made.elapsed());
                    warn!("hardware encoding failed; this display uses OpenH264, and tries hardware again in {}s", rest.as_secs());
                    encoder = None;
                    monitor.keyframe.store(true, Ordering::Relaxed);
                } else {
                    retry_at = Instant::now() + ENCODER_RETRY;
                    monitor.keyframe.store(force, Ordering::Relaxed);
                }
            }
        }
    }
}

/// Whether the hardware encoder may be tried just now.
static HARDWARE: Mutex<HardwarePolicy> = Mutex::new(HardwarePolicy::new());

/// The hardware encoder through Media Foundation where there is one, else OpenH264.
/// `GLASS_ENCODER=software` asks for OpenH264.
struct VideoEncoder {
    kind: Kind,
    /// The frame rate asked for when it was made (viewers' rate within --fps).
    wanted_fps: u32,
    made: Instant,
}

enum Kind {
    /// With the frame rate it runs at (at most SOFTWARE_MAX_FPS).
    Soft(Encoder, u32),
    Hard(mf::MfEncoder),
}

impl VideoEncoder {
    fn new(width: usize, height: usize, fps: u32, bitrate: u32, scale: f64) -> Result<Self> {
        let software = std::env::var("GLASS_ENCODER").is_ok_and(|e| e.eq_ignore_ascii_case("software"));
        if software {
            let mut policy = HARDWARE.lock().unwrap();
            if !policy.is_never() {
                info!("GLASS_ENCODER=software: encoding with OpenH264");
                policy.never();
            }
        }
        let made = Instant::now();
        if HARDWARE.lock().unwrap().allowed(made) && crate::win_capture::hardware_fits((width, height), scale) {
            if WANT_HEVC.load(Ordering::Acquire) {
                match mf::MfEncoder::new(width, height, fps, bitrate, scale, true) {
                    Ok(e) => return Ok(Self { kind: Kind::Hard(e), wanted_fps: fps, made }),
                    Err(e) => {
                        WANT_HEVC.store(false, Ordering::Release);
                        warn!("HEVC encoder unavailable, trying H.264: {e:#}");
                    }
                }
            }
            if !mf::available(false) {
                info!("no hardware H.264 encoder; encoding with OpenH264");
                HARDWARE.lock().unwrap().never();
            } else {
                match mf::MfEncoder::new(width, height, fps, bitrate, scale, false) {
                    Ok(e) => return Ok(Self { kind: Kind::Hard(e), wanted_fps: fps, made }),
                    Err(e) => {
                        let rest = HARDWARE.lock().unwrap().failed(Instant::now(), Duration::ZERO);
                        warn!("hardware encoder unavailable, using OpenH264 and trying again in {}s: {e:#}", rest.as_secs());
                    }
                }
            }
        }
        WANT_HEVC.store(false, Ordering::Release);
        let soft_fps = fps.min(SOFTWARE_MAX_FPS);
        let e = Encoder::new(width, height, soft_fps, bitrate, scale)?;
        Ok(Self { kind: Kind::Soft(e, soft_fps), wanted_fps: fps, made })
    }

    /// On OpenH264 while the hardware encoder had a rest, and it's time to try it again.
    fn hardware_is_back(&self, size: (usize, usize), scale: f64) -> bool {
        !self.is_hardware() && crate::win_capture::hardware_fits(size, scale) && HARDWARE.lock().unwrap().allowed(Instant::now())
    }

    fn hevc(&self) -> bool {
        matches!(&self.kind, Kind::Hard(e) if e.hevc())
    }

    fn is_hardware(&self) -> bool {
        matches!(self.kind, Kind::Hard(_))
    }

    /// Which encoder, for the log.
    fn describe(&self) -> String {
        match &self.kind {
            Kind::Soft(..) => "OpenH264 (software)".into(),
            Kind::Hard(e) => format!("{} (Media Foundation, hardware)", e.name),
        }
    }

    fn fps(&self) -> u32 {
        match &self.kind {
            Kind::Soft(_, fps) => *fps,
            Kind::Hard(e) => e.fps(),
        }
    }

    fn source_size(&self) -> (usize, usize) {
        match &self.kind {
            Kind::Soft(e, _) => e.source_size(),
            Kind::Hard(e) => e.source_size(),
        }
    }

    fn set_bitrate(&mut self, bps: u32) {
        match &mut self.kind {
            Kind::Soft(e, _) => e.set_bitrate(bps),
            Kind::Hard(e) => e.set_bitrate(bps),
        }
    }

    fn encode(&mut self, frame: &Frame, force: bool) -> Result<Option<(Vec<u8>, bool)>> {
        match &mut self.kind {
            Kind::Soft(e, _) => e.encode(frame, force),
            Kind::Hard(e) => e.encode(frame, force),
        }
    }
}

impl VideoSource for Video {
    fn on_resize(&self, f: Arc<dyn Fn() + Send + Sync>) {
        *self.on_resize.lock().unwrap() = Some(f);
    }
    fn streams(&self) -> Vec<DisplayInfo> {
        Video::streams(self)
    }
    fn request_keyframe(&self, stream: Option<u8>) {
        Video::request_keyframe(self, stream)
    }
    fn set_layout(&self, layout: Layout) -> Result<Vec<DisplayInfo>> {
        Video::set_layout(self, layout)
    }
    fn displays(&self) -> Result<Vec<DisplayInfo>> {
        Video::displays(self)
    }
    fn heal(&self) {
        self.follow_displays();
        self.follow_window();
        self.sync_idle();
    }
    fn suspend(&self) {
        self.held.store(false, Ordering::SeqCst);
        self.sync_idle();
        super::screens_awake(false);
    }
    fn resume(&self) {
        super::screens_awake(true);
        self.held.store(true, Ordering::SeqCst);
        self.sync_idle();
    }
    fn suspends(&self) -> bool {
        self.suspends
    }
    fn supports_windows(&self) -> bool {
        true
    }
    fn windows(&self) -> Result<Vec<crate::media::WindowInfo>> {
        Video::windows(self)
    }
    fn supports_hevc(&self) -> bool {
        supports_hevc()
    }
    fn set_hevc(&self, hevc: bool) -> bool {
        let enabled = hevc && supports_hevc();
        if WANT_HEVC.swap(enabled, Ordering::AcqRel) != enabled {
            self.request_keyframe(None);
        }
        enabled
    }
    fn supports_lossless(&self) -> bool {
        true
    }
    fn set_full_colour(&self, on: bool) {
        FULL_COLOUR.store(on, Ordering::Relaxed);
        if !on && let Some(monitors) = self.monitors.lock().unwrap().as_ref() {
            for m in monitors {
                *m.latest.lock().unwrap() = None;
            }
        }
    }
    fn picture(&self, id: u32, max: [u32; 2]) -> Option<crate::lossless::RawFrame> {
        *THUMBS_UNTIL.lock().unwrap() = Some(Instant::now() + Duration::from_secs(10));
        self.sync_idle();
        let frame = {
            let monitors = self.monitors.lock().unwrap();
            let m = monitors.as_ref()?.get(id as usize).filter(|m| m.present.load(Ordering::Relaxed))?;
            let thumb = m.thumb.lock().unwrap();
            let (at, frame) = thumb.as_ref()?;
            // An agent's screenshot wants the pointer: wait for a picture with it in.
            if BAKED_SINCE.lock().unwrap().is_some_and(|since| *at < since) {
                return None;
            }
            frame.clone()
        };
        crate::thumbs::downscale(&frame.bgra, frame.width, frame.height, frame.width * 4, false, max)
    }
    fn set_cursor_baked(&self, on: bool) {
        if CURSOR_BAKED.swap(on, Ordering::Relaxed) != on {
            // The capture loops send a picture with (or without) it on their next pass.
            *BAKED_SINCE.lock().unwrap() = on.then(Instant::now);
        }
    }
    fn frame_generation(&self, stream: u8) -> Option<u64> {
        let monitors = self.monitors.lock().unwrap();
        let m = monitors.as_ref()?.iter().find(|m| m.slot.load(Ordering::Relaxed) == stream as i32)?;
        Some(m.generation.load(Ordering::Relaxed))
    }
    fn raw_frame(&self, stream: u8) -> Option<Arc<crate::lossless::RawFrame>> {
        let monitors = self.monitors.lock().unwrap();
        let m = monitors.as_ref()?.iter().find(|m| m.slot.load(Ordering::Relaxed) == stream as i32)?;
        m.latest.lock().unwrap().clone()
    }
    fn set_target_widths(&self, widths: &[Option<u32>]) {
        crate::scale::set_widths(widths);
    }
    /// Downshifts take effect on the next frame without a keyframe.
    fn set_max_fps(&self, fps: u32) {
        VIEWER_FPS.store(fps, Ordering::Relaxed);
    }
    fn set_bitrate(&self, bps: u32) {
        if let Some(monitors) = self.monitors.lock().unwrap().as_ref() {
            for m in monitors {
                m.bitrate.store(bps, Ordering::Relaxed);
            }
        }
    }
}


/// A rect clipped to a `(width, height)` texture, as a copy box; `None` when nothing's left.
fn texture_box(r: RECT, (w, h): (usize, usize)) -> Option<D3D11_BOX> {
    let clip = |v: i32, max: usize| v.clamp(0, max as i32) as u32;
    let (left, top, right, bottom) = (clip(r.left, w), clip(r.top, h), clip(r.right, w), clip(r.bottom, h));
    (left < right && top < bottom).then_some(D3D11_BOX { left, top, front: 0, right, bottom, back: 1 })
}

/// How much of a `(width, height)` screen the rects cover, at most (overlaps count twice):
/// past about half, one copy of the whole is cheaper than many.
fn covered(rects: &[RECT], (w, h): (usize, usize)) -> f64 {
    let area: u64 = rects
        .iter()
        .filter_map(|&r| texture_box(r, (w, h)))
        .map(|b| (b.right - b.left) as u64 * (b.bottom - b.top) as u64)
        .sum();
    area as f64 / (w * h).max(1) as f64
}
#[cfg(test)]
mod tests {
    #[test]
    fn topology_requires_matching_outputs_even_with_unchanged_screen_count() {
        let screen = Screen {
            device: "DISPLAY2".into(), interfaces: vec![vec![1]], bounds: [-1080, -900, 0, 1020], dpi: 144, rotation: 1,
        };
        let rect = Rect { x: -1080.0, y: -900.0, w: 1080.0, h: 1920.0 };
        assert!(screen.matches("DISPLAY2", rect));
        assert!(screen.identifies("DISPLAY2", &[vec![1]]));
        assert!(!screen.identifies("DISPLAY2", &[vec![2]]), "same output name, different monitor");
        assert!(!screen.matches("DISPLAY3", rect));
        assert!(!screen.matches("DISPLAY2", Rect { w: 1920.0, h: 1080.0, ..rect }));
        assert_ne!(screen, Screen { dpi: 96, ..screen.clone() });
        assert_ne!(screen, Screen { rotation: 3, ..screen.clone() });
    }

    #[test]
    fn capture_stops_when_nobody_needs_pictures() {
        assert!(!capture_wanted(false, false));
        assert!(capture_wanted(true, false), "a viewer or a recording");
        assert!(capture_wanted(false, true), "a screenshot or previews");
    }

    #[test]
    fn only_what_changed_is_copied_back() {
        let r = |left, top, right, bottom| RECT { left, top, right, bottom };
        let size = (1920, 1080);
        let b = super::texture_box(r(10, 20, 110, 70), size).unwrap();
        assert_eq!((b.left, b.top, b.right, b.bottom, b.front, b.back), (10, 20, 110, 70, 0, 1));
        // Clipped to the screen; nothing left is no copy.
        let b = super::texture_box(r(-5, 1000, 2000, 1200), size).unwrap();
        assert_eq!((b.left, b.top, b.right, b.bottom), (0, 1000, 1920, 1080));
        assert!(super::texture_box(r(1920, 0, 2000, 10), size).is_none());
        assert!(super::texture_box(r(50, 50, 50, 60), size).is_none());
        // A line of text is a sliver of the screen; a scrolled window is most of it.
        assert!(super::covered(&[r(0, 0, 800, 20)], size) < 0.01);
        assert!(super::covered(&[r(0, 0, 1920, 900)], size) > 0.6);
    }

    use super::*;

    fn picture(w: usize, h: usize, fill: u8) -> Vec<u8> {
        vec![fill; w * h * 4]
    }

    #[test]
    fn colour_pointers_blend_by_alpha() {
        let mut pixels = picture(4, 4, 0);
        // 2×1: opaque white, then half-transparent white.
        let shape = PointerShape {
            kind: SHAPE_COLOR,
            width: 2,
            height: 1,
            pitch: 8,
            data: vec![255, 255, 255, 255, 255, 255, 255, 128],
        };
        draw_pointer(&mut pixels, 4, 4, 16, &shape, 1, 2);
        let at = |x: usize, y: usize| pixels[y * 16 + x * 4];
        assert_eq!(at(1, 2), 255);
        assert_eq!(at(2, 2), 128);
        assert_eq!(at(0, 2), 0);
        assert_eq!(at(1, 1), 0);
    }

    #[test]
    fn monochrome_pointers_and_then_xor() {
        let mut pixels = picture(2, 1, 0x40);
        // 2×1 pointer: AND row then XOR row. Pixel 0: AND 0, XOR 1 → white. Pixel 1:
        // AND 1, XOR 1 → inverted.
        let shape = PointerShape {
            kind: SHAPE_MONOCHROME,
            width: 2,
            height: 2,
            pitch: 1,
            data: vec![0b0100_0000, 0b1100_0000],
        };
        draw_pointer(&mut pixels, 2, 1, 8, &shape, 0, 0);
        assert_eq!(&pixels[0..3], &[0xFF; 3]);
        assert_eq!(&pixels[4..7], &[0xBF; 3]);
    }

    #[test]
    fn pointers_are_clipped_at_the_edges() {
        let mut pixels = picture(2, 2, 0);
        let shape = PointerShape {
            kind: SHAPE_MASKED_COLOR,
            width: 2,
            height: 2,
            pitch: 8,
            data: vec![9; 16].into_iter().enumerate().map(|(i, v)| if i % 4 == 3 { 0 } else { v }).collect(),
        };
        draw_pointer(&mut pixels, 2, 2, 8, &shape, -1, 1);
        assert_eq!(pixels[8], 9, "the visible part is drawn");
        assert_eq!(pixels[0], 0);
    }

    /// Runs on a real desktop only (CI runners may have none to duplicate).
    #[test]
    #[ignore]
    fn captures_a_display() {
        let (device, _) = outputs().unwrap().into_iter().next().expect("a display");
        let mut dup = Duplicator::new(0, &device).unwrap().expect("desktop duplication support");
        let mailbox = Arc::new(Mailbox::default());
        let tx = FrameSender(mailbox.clone());
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            dup.next(&tx, 0).unwrap();
            if let Ok((frame, _)) = mailbox.recv_timeout(Duration::ZERO) {
                assert_eq!((frame.width, frame.height), dup.rotation.upright((dup.width, dup.height)));
                return;
            }
        }
        panic!("no frame");
    }
}
