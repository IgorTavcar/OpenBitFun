//! Screen capture on X11 (XFCE, i3, xrdp sessions and anything else without a Wayland
//! compositor): each monitor's rectangle of the root window is read through MIT-SHM and
//! handed to that monitor's encoder, exactly where the PipeWire path hands over its frames.
//!
//! X11 has no frame clock to follow, so the DAMAGE extension stands in for one: a grab
//! happens as soon as the server reports that something was drawn, at most once per frame
//! interval, and never while the screen is still. The mailbox keeps only the newest
//! picture, so a frame the encoder was too busy for is dropped, not queued. The pointer
//! isn't part of a root-window grab; XFIXES supplies its image and it is drawn in.
//!
//! While nobody needs pictures, capture pauses as
//! the PipeWire share does: no grabs, so the encoders have nothing to encode.

use std::os::fd::AsRawFd;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use tracing::{info, warn};
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::Event;
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::randr::{self, ConnectionExt as _};
use x11rb::protocol::shm::{self, ConnectionExt as _};
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{self, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;

use super::clock::now_us;
use super::video::{CaptureSink, Rect};
use crate::soft_encode::{Frame, PixelFormat};

/// How often a paused capture looks whether it's wanted again: the most a viewer waits
/// for the first picture after capture resumes.
const PAUSED_CHECK: Duration = Duration::from_millis(100);

/// A monitor's rectangle on the root window, in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Area {
    name: xproto::Atom,
    x: i16,
    y: i16,
    w: u16,
    h: u16,
}

impl Area {
    fn rect(self) -> Rect {
        Rect {
            x: self.x as f64,
            y: self.y as f64,
            w: self.w as f64,
            h: self.h as f64,
        }
    }
}

type Install = dyn Fn(&[(u32, Rect)]) -> Result<Vec<CaptureSink>> + Send;

/// Before choosing a monitor, synchronize with the capture thread's own
/// connection. A redial can beat both the RandR event and the periodic poll.
pub(super) struct Refresh(mpsc::Sender<mpsc::Sender<()>>);

impl Refresh {
    pub(super) fn wait(&self) -> Result<()> {
        let (done, result) = mpsc::channel();
        self.0.send(done).context("X11 capture stopped")?;
        result.recv_timeout(Duration::from_secs(2)).context("X11 display update failed")
    }
}

/// Each new arrangement has fresh sinks. RandR names keep their session ids
/// even if the primary changes or an output in the middle is unplugged.
struct Screens {
    names: Vec<xproto::Atom>,
    targets: Vec<Target>,
    install: Box<Install>,
    refresh: mpsc::Receiver<mpsc::Sender<()>>,
}

fn screen_id(names: &mut Vec<xproto::Atom>, name: xproto::Atom) -> u32 {
    if let Some(i) = names.iter().position(|&n| n == name) {
        return i as u32;
    }
    names.push(name);
    (names.len() - 1) as u32
}

impl Screens {
    fn update(&mut self, conn: &RustConnection, areas: Vec<Area>) -> Result<bool> {
        if self.targets.iter().map(|t| t.area).eq(areas.iter().copied()) {
            return Ok(false);
        }
        let layout: Vec<_> = areas.iter().map(|a| (screen_id(&mut self.names, a.name), a.rect())).collect();
        let sinks = (self.install)(&layout)?;
        ensure!(sinks.len() == layout.len(), "incomplete X11 capture layout");
        for target in self.targets.drain(..) {
            if let Some(segment) = target.segment {
                segment.release(conn);
            }
        }
        self.targets = areas.into_iter().zip(sinks).map(|(area, sink)| Target { area, sink, segment: None }).collect();
        Ok(true)
    }
}

/// Connects to the X server and starts the thread that feeds the monitors.
pub(super) fn start(fps: u32, install: Box<Install>) -> Result<Refresh> {
    let (conn, screen) = x11rb::connect(None).context("connecting to the X server")?;
    let root = conn.setup().roots[screen].root;
    let format = pixel_format(&conn, screen)?;
    ensure!(
        conn.extension_information(shm::X11_EXTENSION_NAME)?.is_some(),
        "the X server has no MIT-SHM extension"
    );
    conn.shm_query_version()?.reply().context("MIT-SHM")?;

    let has_randr = conn.extension_information(randr::X11_EXTENSION_NAME)?.is_some()
        && conn.randr_query_version(1, 5)?.reply().is_ok_and(|v| (v.major_version, v.minor_version) >= (1, 5));
    let areas = monitors(&conn, root, has_randr)?;
    ensure!(!areas.is_empty(), "the X server reports no screen");
    let (request, refresh) = mpsc::channel();
    let mut screens = Screens { names: Vec::new(), targets: Vec::new(), install, refresh };
    screens.update(&conn, areas)?;

    std::thread::Builder::new()
        .name("glass-x11".into())
        .spawn(move || {
            if let Err(e) = run(conn, root, format, &mut screens, fps, has_randr) {
                warn!("X11 capture stopped: {e:#}");
                let _ = (screens.install)(&[]);
                super::permissions::set_screen_cast_granted(false);
            }
        })
        .context("starting capture thread")?;
    Ok(Refresh(request))
}

/// The byte order of a root-window grab: 32 bits per pixel, alpha unused.
fn pixel_format(conn: &RustConnection, screen: usize) -> Result<PixelFormat> {
    let setup = conn.setup();
    let root = &setup.roots[screen];
    let bpp = setup
        .pixmap_formats
        .iter()
        .find(|f| f.depth == root.root_depth)
        .map(|f| f.bits_per_pixel);
    ensure!(
        bpp == Some(32) && setup.image_byte_order == xproto::ImageOrder::LSB_FIRST,
        "unsupported X11 screen format: depth {}, {bpp:?} bits per pixel",
        root.root_depth
    );
    let visual = root
        .allowed_depths
        .iter()
        .flat_map(|d| &d.visuals)
        .find(|v| v.visual_id == root.root_visual)
        .context("root visual not found")?;
    match (visual.red_mask, visual.blue_mask) {
        (0x00ff_0000, 0x0000_00ff) => Ok(PixelFormat::Bgrx),
        (0x0000_00ff, 0x00ff_0000) => Ok(PixelFormat::Rgbx),
        (red, blue) => bail!("unsupported X11 colour masks: red {red:#x}, blue {blue:#x}"),
    }
}

/// Every monitor's area, the primary first. Only expose the root window
/// on servers without monitor support, never as a missing output's substitute.
fn monitors(conn: &RustConnection, root: xproto::Window, has_randr: bool) -> Result<Vec<Area>> {
    let screen = conn.get_geometry(root)?.reply()?;
    let mut areas = Vec::new();
    if has_randr {
        let reply = conn.randr_get_monitors(root, true)?.reply()?;
        let mut list = reply.monitors;
        list.sort_by_key(|m| !m.primary);
        for m in list {
            // Clipped to the screen: a grab that reaches past it is refused.
            let (x, y) = (m.x.max(0), m.y.max(0));
            let w = (m.x as i32 + m.width as i32).min(screen.width as i32) - x as i32;
            let h = (m.y as i32 + m.height as i32).min(screen.height as i32) - y as i32;
            if w > 0 && h > 0 {
                areas.push(Area { name: m.name, x, y, w: w as u16, h: h as u16 });
            }
        }
    } else if screen.width > 0 && screen.height > 0 {
        areas.push(Area { name: 0, x: 0, y: 0, w: screen.width, h: screen.height });
    }
    Ok(areas)
}

struct Target {
    sink: CaptureSink,
    area: Area,
    segment: Option<Segment>,
}

/// Shared memory the X server writes a grab into, so pixels never cross the socket.
struct Segment {
    id: shm::Seg,
    ptr: *mut u8,
    len: usize,
}

// SAFETY: the mapping belongs to whichever thread holds the `Segment`; nothing else has
// the pointer.
unsafe impl Send for Segment {}

impl Segment {
    fn new(conn: &RustConnection, len: usize) -> Result<Self> {
        // SAFETY: plain System V calls; the segment is marked for removal as soon as both
        // sides are attached, so it can't outlive them.
        unsafe {
            let shmid = libc::shmget(libc::IPC_PRIVATE, len, libc::IPC_CREAT | 0o600);
            ensure!(shmid >= 0, "shmget: {}", std::io::Error::last_os_error());
            let ptr = libc::shmat(shmid, std::ptr::null(), 0);
            if ptr as isize == -1 {
                let e = std::io::Error::last_os_error();
                libc::shmctl(shmid, libc::IPC_RMID, std::ptr::null_mut());
                bail!("shmat: {e}");
            }
            let attached = conn
                .generate_id()
                .map_err(anyhow::Error::from)
                .and_then(|id| Ok((id, conn.shm_attach(id, shmid as u32, false)?.check()?)));
            libc::shmctl(shmid, libc::IPC_RMID, std::ptr::null_mut());
            match attached {
                Ok((id, ())) => Ok(Self { id, ptr: ptr.cast(), len }),
                Err(e) => {
                    libc::shmdt(ptr);
                    Err(e.context("attaching shared memory to the X server"))
                }
            }
        }
    }

    fn bytes(&self) -> &[u8] {
        // SAFETY: `ptr` maps `len` bytes until `release`. The server only writes while a
        // grab is in flight, and `grab` reads after its reply.
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }

    fn release(self, conn: &RustConnection) {
        let _ = conn.shm_detach(self.id);
    }
}

impl Drop for Segment {
    fn drop(&mut self) {
        // SAFETY: mapped by `shmat` in `new`, and not used after this.
        unsafe { libc::shmdt(self.ptr.cast()) };
    }
}

/// The pointer's picture: premultiplied ARGB, one `u32` per pixel.
struct Cursor {
    w: i32,
    h: i32,
    hot: (i32, i32),
    pixels: Vec<u32>,
}

impl Cursor {
    fn fetch(conn: &RustConnection) -> Option<Self> {
        let c = conn.xfixes_get_cursor_image().ok()?.reply().ok()?;
        (c.cursor_image.len() == c.width as usize * c.height as usize).then(|| Self {
            w: c.width as i32,
            h: c.height as i32,
            hot: (c.xhot as i32, c.yhot as i32),
            pixels: c.cursor_image,
        })
    }

    /// Blends the cursor into a `w`×`h` frame with its hotspot at `at`.
    fn draw(&self, frame: &mut [u8], w: i32, h: i32, at: (i32, i32), format: PixelFormat) {
        let (left, top) = (at.0 - self.hot.0, at.1 - self.hot.1);
        for cy in 0..self.h {
            let y = top + cy;
            if y < 0 || y >= h {
                continue;
            }
            for cx in 0..self.w {
                let x = left + cx;
                if x < 0 || x >= w {
                    continue;
                }
                let p = self.pixels[(cy * self.w + cx) as usize];
                let alpha = p >> 24;
                if alpha == 0 {
                    continue;
                }
                let (r, g, b) = ((p >> 16) & 0xff, (p >> 8) & 0xff, p & 0xff);
                let src = if matches!(format, PixelFormat::Rgbx) { [r, g, b] } else { [b, g, r] };
                let o = (y * w + x) as usize * 4;
                for (d, s) in frame[o..o + 3].iter_mut().zip(src) {
                    *d = (s + *d as u32 * (255 - alpha) / 255).min(255) as u8;
                }
            }
        }
    }
}

fn run(
    conn: RustConnection,
    root: xproto::Window,
    format: PixelFormat,
    screens: &mut Screens,
    fps: u32,
    has_randr: bool,
) -> Result<()> {
    let fd = conn.stream().as_raw_fd();
    let period = || Duration::from_secs_f64(1.0 / fps.clamp(1, 240).min(super::video::requested_fps()) as f64);

    // Without DAMAGE every interval is a grab; without XFIXES the pointer isn't drawn.
    let damage = if conn.extension_information(damage::X11_EXTENSION_NAME)?.is_some()
        && conn.damage_query_version(1, 1)?.reply().is_ok()
    {
        let id = conn.generate_id()?;
        conn.damage_create(id, root, damage::ReportLevel::NON_EMPTY)?.check()?;
        Some(id)
    } else {
        warn!("the X server has no DAMAGE extension: capturing every frame, even when nothing changes");
        None
    };
    let has_xfixes = conn.extension_information(xfixes::X11_EXTENSION_NAME)?.is_some()
        && conn.xfixes_query_version(5, 0)?.reply().is_ok();
    if has_xfixes {
        conn.xfixes_select_cursor_input(root, xfixes::CursorNotifyMask::DISPLAY_CURSOR)?;
    } else {
        warn!("the X server has no XFIXES extension: the pointer won't show in the stream");
    }
    if has_randr {
        use randr::NotifyMask;
        conn.randr_select_input(root, NotifyMask::SCREEN_CHANGE | NotifyMask::CRTC_CHANGE
            | NotifyMask::OUTPUT_CHANGE | NotifyMask::RESOURCE_CHANGE)?;
    }
    let mut cursor = has_xfixes.then(|| Cursor::fetch(&conn)).flatten();
    let mut pointer = (0i16, 0i16);
    let (mut dirty, mut resized, mut first) = (true, false, true);
    let mut paused = false;
    let mut last = Instant::now() - period();
    let mut checked = Instant::now();
    loop {
        let interval = period();
        if let Ok(done) = screens.refresh.try_recv() {
            checked = Instant::now();
            dirty |= screens.update(&conn, monitors(&conn, root, has_randr)?)?;
            let _ = done.send(());
        }
        if !super::video::capturing() {
            // No grabs and no pointer queries. Follow layout metadata even
            // while an unplugged screen is waiting for a new selection.
            paused = true;
            while let Some(event) = conn.poll_for_event()? {
                if matches!(event, Event::RandrScreenChangeNotify(_) | Event::RandrNotify(_)) {
                    resized = true;
                }
            }
            if resized || checked.elapsed() >= Duration::from_secs(1) {
                checked = Instant::now();
                resized = false;
                screens.update(&conn, monitors(&conn, root, has_randr)?)?;
            }
            conn.flush()?;
            wait(fd, PAUSED_CHECK);
            continue;
        }
        if paused {
            // Anything may have changed meanwhile: the pointer's image, and every pixel.
            paused = false;
            resized = true;
            cursor = has_xfixes.then(|| Cursor::fetch(&conn)).flatten();
            dirty = true;
        }
        // Pointer moves aren't damage, so its position is asked for each pass.
        if has_xfixes {
            let p = conn.query_pointer(root)?.reply()?;
            if (p.root_x, p.root_y) != pointer {
                pointer = (p.root_x, p.root_y);
                dirty = true;
            }
        }
        // Drained last before waiting: a reply read above may have buffered events, and
        // the socket alone wouldn't wake for those.
        while let Some(event) = conn.poll_for_event()? {
            match event {
                Event::DamageNotify(_) => dirty = true,
                Event::XfixesCursorNotify(_) => {
                    cursor = Cursor::fetch(&conn);
                    dirty = true;
                }
                Event::RandrScreenChangeNotify(_) | Event::RandrNotify(_) => resized = true,
                _ => {}
            }
        }
        // Virtual RandR monitors can be added without changing the root
        // window or emitting a screen-change event. Query metadata only.
        if resized || checked.elapsed() >= Duration::from_secs(1) {
            checked = Instant::now();
            resized = false;
            dirty |= screens.update(&conn, monitors(&conn, root, has_randr)?)?;
        }
        if damage.is_none() {
            dirty = true;
        }
        // No output has been chosen yet. Do not grab even a thumbnail from
        // another monitor while waiting for the controller to select one.
        if !screens.targets.iter().any(|t| t.sink.selected()) && !super::video::pictures_requested() {
            dirty = true;
            conn.flush()?;
            wait(fd, PAUSED_CHECK);
            continue;
        }
        if dirty && last.elapsed() >= interval {
            // Cleared before the grab: anything drawn after it is reported again.
            if let Some(id) = damage {
                conn.damage_subtract(id, x11rb::NONE, x11rb::NONE)?;
            }
            // Absorb sub-frame scheduler jitter without a burst of catch-up
            // captures when a still desktop becomes active again.
            let now = Instant::now();
            last = (last + interval).clamp(now - interval / 16, now);
            dirty = false;
            let mut failed = false;
            for (i, target) in screens.targets.iter_mut().enumerate() {
                match grab(&conn, root, target, format, cursor.as_ref(), pointer) {
                    Ok(()) => {
                        if first {
                            info!("screen {i}: first frame");
                        }
                    }
                    // Usually a grab that raced a resolution change.
                    Err(e) => {
                        tracing::debug!("screen {i}: grab failed: {e:#}");
                        failed = true;
                    }
                }
            }
            if !failed {
                first = false;
                continue;
            }
            (resized, dirty) = (true, true);
        }
        conn.flush()?;
        let timeout = if dirty { interval.saturating_sub(last.elapsed()) } else { interval };
        wait(fd, timeout);
    }
}

fn grab(
    conn: &RustConnection,
    root: xproto::Window,
    target: &mut Target,
    format: PixelFormat,
    cursor: Option<&Cursor>,
    pointer: (i16, i16),
) -> Result<()> {
    let Area { x, y, w, h, .. } = target.area;
    let len = w as usize * h as usize * 4;
    if target.segment.as_ref().is_none_or(|s| s.len != len) {
        if let Some(old) = target.segment.take() {
            old.release(conn);
        }
        target.segment = Some(Segment::new(conn, len)?);
    }
    let segment = target.segment.as_ref().unwrap();

    let captured_us = now_us();
    conn.shm_get_image(root, x, y, w, h, !0, xproto::ImageFormat::Z_PIXMAP.into(), segment.id, 0)?
        .reply()?;
    let mut pixels = target.sink.buffer();
    pixels.clear();
    pixels.extend_from_slice(segment.bytes());
    if let Some(cursor) = cursor {
        let at = (pointer.0 as i32 - x as i32, pointer.1 as i32 - y as i32);
        cursor.draw(&mut pixels, w as i32, h as i32, at, format);
    }
    // Replaces a frame the encoder hasn't started on: it always gets the newest.
    target.sink.put(
        Frame {
            width: w as usize,
            height: h as usize,
            stride: w as usize * 4,
            format,
            data: pixels,
        },
        captured_us,
    );
    Ok(())
}

/// Sleeps until the X server sends something or `timeout` passes.
fn wait(fd: std::os::fd::RawFd, timeout: Duration) {
    if timeout.is_zero() {
        return;
    }
    let mut poll = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
    let ms = timeout.as_millis().clamp(1, 1000) as i32;
    // SAFETY: one valid pollfd; the connection owns `fd` for the life of the thread.
    unsafe { libc::poll(&mut poll, 1, ms) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primary_reorder_and_hotplug_do_not_reassign_display_ids() {
        let mut names = Vec::new();
        assert_eq!([31, 42, 53].map(|n| screen_id(&mut names, n)), [0, 1, 2]);
        assert_eq!([53, 31].map(|n| screen_id(&mut names, n)), [2, 0]);
        assert_eq!([53, 64, 31].map(|n| screen_id(&mut names, n)), [2, 3, 0]);
        assert_eq!(screen_id(&mut names, 42), 1);
    }

    fn cursor(pixel: u32) -> Cursor {
        Cursor { w: 1, h: 1, hot: (0, 0), pixels: vec![pixel] }
    }

    #[test]
    fn cursor_blends_into_the_frame() {
        // A 2x1 white frame; an opaque red pixel lands on the second one only.
        let mut frame = vec![255u8; 8];
        cursor(0xffff_0000).draw(&mut frame, 2, 1, (1, 0), PixelFormat::Bgrx);
        assert_eq!(frame, [255, 255, 255, 255, 0, 0, 255, 255]);
        // Half-transparent black (premultiplied) halves what's under it.
        let mut frame = vec![200u8; 4];
        cursor(0x8000_0000).draw(&mut frame, 1, 1, (0, 0), PixelFormat::Bgrx);
        assert_eq!(frame[..3], [99, 99, 99]);
        // RGBx frames take the channels the other way round.
        let mut frame = vec![0u8; 4];
        cursor(0xffff_0000).draw(&mut frame, 1, 1, (0, 0), PixelFormat::Rgbx);
        assert_eq!(frame[..3], [255, 0, 0]);
    }

    #[test]
    fn cursor_is_clipped_at_the_edges() {
        let big = Cursor { w: 3, h: 3, hot: (1, 1), pixels: vec![0xffff_ffff; 9] };
        let mut frame = vec![0u8; 2 * 2 * 4];
        // Hotspot on the top-left pixel, and well outside: neither may write out of bounds.
        big.draw(&mut frame, 2, 2, (0, 0), PixelFormat::Bgrx);
        assert_eq!(frame[..3], [255, 255, 255]);
        big.draw(&mut frame, 2, 2, (-10, 50), PixelFormat::Bgrx);
    }
}
